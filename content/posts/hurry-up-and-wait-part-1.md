---
title: "Hurry Up and Wait: The Life of an RL Sandbox (Part 1)"
date: 2026-10-19
summary: "How I built a gVisor sandbox service for agent RL."
bib: hurry-up-and-wait-part-1.bib
series: Hurry Up and Wait
part: 1
---

**TL;DR:** I built a gVisor sandbox service for agentic RL, and then spent a long time fitting more sandboxes onto the same VMs while keeping them isolated and their rewards correct. Almost every RL task has its own image, and agents spend much of each rollout waiting for the model. This post covers how the service deals with both:

- Starting a sandbox in about a second by reading its image lazily.
- Fitting the image corpus on a single disk by deduplicating file content.
- Making sure a crashed reader daemon or a corrupt chunk ends a read with an error instead of wrong data.
- Pausing each sandbox at every model wait and moving its pages to swap under memory pressure.
- Detecting those waits from packet headers on the worker.
- Prefetching a sandbox's memory before it resumes.

The code is on GitHub: [rlrs/sandboxes](https://github.com/rlrs/sandboxes).

---

Over the past few months I built this service as a single developer at [Danish Foundation Models](https://www.foundationmodels.dk/), with heavy help from AI coding assistants, while scaling up our post-training runs. This post documents what worked, what broke, and the numbers we're seeing.

## 1. Introduction

Every rollout in agentic RL needs a sandbox to run the code the policy model writes, and tests in the same sandbox compute the reward. We run these sandboxes on a fixed set of cloud VMs from research grants. Any memory, disk, or time a sandbox spends on something other than the agent's work means fewer rollouts on those machines.

Two constraints shape the design. Code from a model in training can crash a shared host kernel, so each sandbox needs its own kernel boundary even though our cloud VMs have no `/dev/kvm`. And the infrastructure has to fail visibly: if an image read breaks on our side, the orchestrator must see a sandbox error and mask the rollout out of training instead of scoring an infrastructure fault as the agent's mistake.

Within those limits, most of the cost comes from images and waiting. Almost every RL task has its own image; pulling gigabytes up front makes the agent wait for files its first commands never touch. Between tool calls, the agent waits for the model while its sandbox sits idle holding live memory.

Standard sandbox optimizations come from other workloads (serverless functions, CI jobs, and development environments) and don't fit RL rollouts. Serverless platforms run a few images many times, so warm pools work. CI runs a few images per repo and stays CPU-bound for minutes, so build speed matters more than startup. Development sandboxes sit idle for hours while a user is away, so writing memory to disk pays off.

Neither warm pools nor disk hibernation fits an RL rollout. With an image per task, warm pools don't apply. Model waits last seconds to minutes: long enough for idle memory to pile up across many sandboxes, yet too short to justify writing that memory to disk only to read it straight back.

We also train asynchronously: a new rollout starts as soon as another finishes, so the trainer keeps receiving data while slow rollouts wrap up. On our workers, memory runs out before CPU does, making RAM the bottleneck. By Little's law [@little1961], the number of live sandboxes equals the rollout completion rate times how long each rollout lasts. To feed the trainer at a fixed rate, every extra second of overhead keeps more sandboxes alive at once and uses more RAM, most of it sitting idle during model waits. Cutting overhead and shrinking waiting memory therefore go hand in hand.

In GRPO-style training, rollouts are generated in groups for the same prompt and scored relative to each other, so a slow rollout delays its whole group. The trainer accepts a group only if it lags behind the current policy by at most K versions. In the figure below, a slow sandbox create holds group B past that off-policy limit, and the trainer drops it.

![Asynchronous training with K = 3, and synchronous training below for comparison. A slow sandbox create holds up group B (red) past the off-policy limit, so B is dropped, while the other highlighted group, A, trains. Hatching marks sandbox overhead.](hurry-up-and-wait-part-1/02-async-timeline.svg)

The sandbox service runs on a gateway VM and a set of worker VMs. Each sandbox depends on three paths, numbered below:

1. The orchestrator sends commands to the gateway, which forwards them to the node daemon on a worker. The node daemon runs the sandboxes under gVisor, and the gateway tracks sandbox state in PostgreSQL.
2. The agent calls the model through a relay on the gateway VM.
3. Workers fetch image bytes from a store node in front of object storage.

![The platform around a sandbox, and the three paths it depends on: commands through the gateway (1), model calls through the relay (2), and image bytes from the store node (3).](hurry-up-and-wait-part-1/01-platform.svg)

## 2. Isolation under gVisor

An agent in training executes whatever the policy model writes, sometimes as root, and ordinary commands can be enough to crash a kernel. DSec [@dsec] reported losing hosts this way: a recursive `grep` from `/` crashed the host kernel on `/proc/kpagecgroup`, and an agent using `XFS_IOC_SWAPEXT` to bypass file permissions corrupted XFS metadata. With plain containers, every sandbox on a worker shares the host kernel, so a single bug takes down the whole machine.

The usual fix is a microVM per sandbox, giving each one its own guest kernel while the host handles only VM exits. Both DSec and Kimi K3's AgentEnv [@kimik3] moved to VMs after agents crashed kernels. MicroVMs need `/dev/kvm` on the host (bare metal, nested virtualization, or a custom host kernel), and our cloud VMs have none of those.

gVisor needs none of them either. Its user-space kernel, the Sentry, is a Go process that implements Linux syscalls on top of an ordinary host. On gVisor's systrap platform, the host kernel traps each guest syscall and hands it to the Sentry, which makes only a small set of host syscalls allowed by a seccomp filter.

|  | Containers (runc) | gVisor | MicroVM (Firecracker) |
| --- | --- | --- | --- |
| Handles a guest syscall | The host kernel | The Sentry | A guest kernel |
| Needs on the host | Any Linux | Any Linux with seccomp | `/dev/kvm` |
| A bug in that code takes down | The host | One sandbox | One VM |

### 2.1 Compatibility and limits

Because the Sentry reimplements Linux, I expected plenty of tasks to break under it, yet few did. When I first ran Prime Intellect's environments under gVisor, most set up unchanged; the failures had mundane causes like a gated dataset or missing image, never a missing syscall. A few tasks hit gVisor bugs around POSIX default ACLs and the umask, and passed once I fixed those.

Tencent [@tencent-gvisor] compared gVisor against runc on paired RL task runs and saw pass rates about 1.7 points lower, partly because slower syscalls expose timing races in the tasks' own code.

gVisor does have hard boundaries. Tasks that need systemd, mounts, devices, or kernel modules fail at sandbox creation and still require a full VM. Docker can run inside gVisor only with extra `runsc` flags that loosen network isolation, so we leave it unsupported for now. MicroVMs also have one scaling trick gVisor lacks: a group of sandboxes can boot from a single prepared VM and share its memory copy-on-write (DSec [@dsec] runs microVMs alongside its containers for this reason).

### 2.2 Overhead

The Sentry is light on memory: an idle one adds about 16 MiB to its sandbox's cgroup, and image reads pass through the host page cache so sandboxes on the same image share cached pages.

The real cost is time, because every guest syscall makes a round trip to the Sentry. On a warm cache, common commands took about twice their native time. Syscall-heavy tools suffer most (`import torch` alone makes roughly 26,000 syscalls, according to Modal [@modal-snapshots]), while compute-bound tools barely notice. Longer tool calls stretch every rollout, which by Little's law keeps more sandboxes alive at once.

## 3. Getting the image

When the orchestrator dispatches a group of rollouts to a worker, that worker rarely has the task's image cached yet, and none of the group's sandboxes can start until it does.

### 3.1 Whole-image pulls and lazy reads

The simplest approach is to pull the image with Docker, unpack it, and start the sandbox. In a test across 40 SWE-bench images, creating a sandbox on a cold worker took 92 s at the median (and 211 s at p95). Because a group finishes only when its slowest rollout does, a slow pull holds back the whole group and makes its rollouts staler by the time they reach the trainer.

Worse, most of those pulled bytes were never read: Docker moved 30 to 50 MB for every MB read by a rollout's first commands. Instead, the node daemon mounts each image lazily as an EROFS filesystem, with a reader daemon fetching file chunks on demand the first time a sandbox touches them. The sandbox starts as soon as the worker has the image's metadata, cutting cold-start creates from 92 s to 1.3 s at the median:

| Pull test, 40 SWE-bench images | p50 | p95 |
| --- | --: | --: |
| Docker pull | 92 s | 211 s |
| Lazily loaded EROFS | 1.3 s | 2.4 s |

The reader daemon still fetches every byte the sandbox touches, just during the agent's first commands instead of before startup. In a cold `pip --version`, those fetches accounted for most of the 1.1 s runtime, and if the store node stalls, the running sandbox waits on it.

Whole-image pulls remain the simpler choice when a worker runs only a few distinct images, or when sandboxes read most of an image's contents.

### 3.2 Sharing bytes across independently built images

Lazy reads solve worker startup, but the store node still has to fit the entire image corpus on its 2 TB disk. Stored as OCI layers plus their EROFS conversions, our prebuilt images alone took about 3 TB.

Many images in a corpus start from the same base, so layer-based storage should keep a single copy of each shared layer. In practice, layers rarely match. Two ScaleSWE task images with nearly 99% of their file bytes in common shared zero bytes when stored by layer chain, because OCI hashes the tar stream (including file order, mtimes, and tar headers), which rarely matches across independent builds.

To share bytes across independent builds, the store has to deduplicate by file contents alone. The converter splits each file into **chunks** identified by content hash, looks each chunk up in a chunk index, compresses only the new ones, and appends them to pack files in S3.

An image then becomes its metadata plus a list of chunk references. The converter writes both in RAFS v6, the image format of the Nydus project [@nydus], which uses the EROFS on-disk layout so the host kernel can mount it directly. The reader daemon behind the mount is the Nydus daemon, `nydusd`.

![Storage per image family on the 181-image sample, as OCI layers plus EROFS against the chunk store.](hurry-up-and-wait-part-1/05-chunk-store.svg)

Single-source image families such as TMax and ScaleSWE shrank about 20 times. Across the whole prebuilt corpus, storage dropped roughly 9 times, from 3 TB down to 331 GB, comfortably inside the store node's 2 TB disk.

The converter slices files at fixed offsets from the start of each file. Content-defined chunking (used by many backup and dedup tools) handles mid-file insertions better, but container images rarely change that way: package installs add or replace whole files, so identical files produce identical fixed-offset chunks with far less complexity.

> **An aside on Nydus's own chunk dictionary.** Before building the chunk index, I tried Nydus's built-in chunk dictionary. It silently wrote wrong bytes into some image files and then aborted partway through at a RAFS v6 limit, so I replaced it with my own index.

One early conversion bug cut import speed in half: the converter ran `mkfs.erofs -T0` from erofs-utils [@erofs-utils], which zeroes every file's mtime. Because Python validates `.pyc` bytecode against the source file's mtime, every sandbox recompiled every `.pyc` on first import. Keeping build-time mtimes fixed it immediately, and since chunk IDs depend only on file contents, deduplication stayed intact.

### 3.3 Making the reader daemon fail closed

Suppose the reader daemon crashes while a sandbox imports a library, and the kernel completes the read with zeroed pages instead of an error. Python rejects source files containing null bytes, and the dynamic loader rejects a zeroed shared library, so the import fails with a baffling error. The orchestrator masks rollouts that fail with a sandbox error so they stay out of training; when the daemon never reports a failure, the rollout gets scored 0 as if the agent broke its own code. A zeroed data file, such as a test fixture, is even worse, because the tests run to completion on corrupted input.

The Linux kernel offers four main ways to hand page-cache misses to a userspace daemon. I compared them primarily on one question: when the daemon dies, do pending reads return an error or silently return zeros?

| Mechanism | Daemon restart | Daemon death |
| --- | --- | --- |
| FUSE | Takeover if a supervisor holds the `/dev/fuse` fd | `ENOTCONN` |
| EROFS over cachefiles on-demand [@cachefiles] (fscache) | Plain restart broke every mount (`ENOBUFS`) | Mounts unusable |
| fanotify `FAN_PRE_ACCESS` | A new listener can register | **Open**: pending events answered ALLOW |
| NBD + kernel EROFS | None in nydusd | **EIO** in 45 ms |

With fanotify, dying listeners failed open and let the sandbox read zeros. FUSE failed closed, but it sends a userspace request on every uncached path lookup, and a single Python import walks dozens of directories. With fscache, restarting the daemon broke every active mount.

I went with stock `nydusd` in NBD mode. Linux's network block device (NBD) [@nbd] forwards block reads over a socket to a userspace server, and in our comparison it failed closed: when `nydusd` died, the kernel's NBD driver failed pending reads with `EIO` within 45 ms. `nydusd` exposes each RAFS v6 image as a block device mounted by the host kernel as EROFS, so the kernel serves metadata straight from its own page cache without waking `nydusd`.

![The layers of a gVisor sandbox. Image reads come through nydusd and the shared host page cache, while guest writes stay in the Sentry.](hurry-up-and-wait-part-1/04-gvisor-layers.svg)

A live `nydusd` can still receive wrong bytes if a fault hits S3, the store node, or the chunk index and returns the wrong slice of a pack file. Since `nydusd` is the last process to touch the bytes before the kernel, it checks every chunk against its expected digest. The gateway signs each image's root digest with an Ed25519 key, the node daemon verifies that signature before starting `nydusd`, and a hash chain runs from the root down to the SHA-256 of every chunk. On any mismatch, `nydusd` returns `EIO` (the exact same signal the kernel raises when `nydusd` dies), and the orchestrator masks the rollout either way. Because verification happens end-to-end in `nydusd`, we don't have to trust S3, the store node, or the chunk index, and we can swap any of them without reworking the checks.

When the store node is slow, reads block until the fetch finishes. Some GETs to our object storage stalled and stalled again on retry, so `nydusd` retries a fetch for up to 270 s. We set the kernel's NBD timeout higher than that because each NBD timeout permanently closes one of the device's connections. A stalled fetch therefore adds directly to the agent's command time while the sandbox keeps holding its memory.

## 4. Waiting for the model

After each tool call, the agent sends the output to the model and waits for the next action. I'll assume waits of 15 to 25 s below, matching our load tests (real waits depend on the model, output length, and inference queueing). During each wait, the agent's processes do nothing, yet the sandbox keeps its memory: about 0.54 GiB on average in a production snapshot of real agents. The node daemon can either leave that memory in RAM or write it to disk and read it back before the next turn, trading wake latency for lower memory usage.

### 4.1 Keeping the memory or writing it out

The standard way to reclaim an idle sandbox's RAM is hibernation: gVisor writes guest memory to disk and frees the RAM, and the node daemon restores it before the sandbox resumes. During a 20-second model wait, writing a guest out and reading it back takes nearly as long as the wait itself, and the agent sits blocked on the restore before its next turn.

Gray's five-minute rule answers the same question for database pages: keep a page in RAM if it will be touched again within about five minutes, and otherwise push it to disk [@gray1987]. For a sandbox holding $R$ bytes through a wait of $t_w$ seconds, where hibernating writes $F$ bytes, hibernating pays off only when

$$t_w \, R > T \, F, \qquad T = 300\ \text{s}$$

Hibernating writes at least the guest's memory, so $F \ge R$, putting the break-even wait at five minutes or more. Any file writes inside the guest push $F$ and the threshold higher still, whereas model waits are more than ten times shorter.

I therefore keep waiting sandboxes in memory and pause them instead. When the worker runs short of RAM, the node daemon pushes pages of paused sandboxes to swap. The kernel writes out only the coldest pages and faults back only what the guest actually touches, whereas hibernation writes all of $F$ before freeing a byte. The daemon hibernates a sandbox only as a last resort, such as when swap fills up.

### 4.2 Pausing, reclaiming, and thawing a sandbox

Because the Sentry holds all guest kernel state in its own memory, gVisor can pause or hibernate a sandbox by itself. `runsc pause` stops the agent's processes while leaving guest memory in RAM; pausing or resuming a sandbox took under 10 ms at the median. Pausing frees no memory directly, but it makes swapping cheap: a paused guest burns no CPU and touches no pages, so anything pushed to swap stays there until resume. The Sentry itself keeps running the whole time, so its network stack can still receive the model's response.

When the worker runs low on memory, the node daemon writes to `memory.reclaim` in a paused sandbox's cgroup, pushing its pages to swap on the worker's NVMe. Because model waits have similar durations, the sandbox that has waited longest is likeliest to wake next, so the daemon reclaims the *most recently* paused sandboxes first.

DSec [@dsec] freezes a container's cgroup before reclaiming it. Reclaim doesn't actually need a freeze, since the kernel reclaims from a cgroup whether or not its tasks run; under gVisor, freezing the cgroup would also stop the Sentry and prevent it from acknowledging the model's reply.

Letting a resumed guest fault its pages back from swap one by one is slow, because each page fault stalls a guest thread while the kernel reads a few surrounding pages. Instead, the node daemon prefetches the pages before resuming the guest. gVisor stores all guest memory in a single file; I patched gVisor to expose that file on the host so the daemon can read it in parallel across eight threads. In a prefetch benchmark, reading the memory file this way was 4 to 6 times faster than letting the guest fault the same pages back in.

### 4.3 Detecting model waits from packet headers

To pause on every model wait, the node daemon has to know when a model call starts and when the reply arrives. Since model calls already pass through the relay, my first design let the relay drive every pause: on an outgoing call, the relay asked the gateway to pause the sandbox; before delivering the reply, it asked the gateway to thaw it, with both services recording every transition in PostgreSQL. That put the gateway and PostgreSQL on the hot path of every model call, so a slow or restarting gateway would stall every agent in the fleet at its next turn.

Both the agent's request and the model's reply already pass through the worker's kernel as packets on the relay connection, so the node daemon now makes the pause decision locally from packet headers. An nftables rule mirrors headers on the relay connection to an NFLOG group, which the daemon reads over netlink. On each turn:

- The agent finishes a command and sends the output to the relay over plain HTTP on the private network.
- After 50 ms with no reply, the daemon checks the sandbox's CPU usage over that window. If it was near zero, the daemon pauses the sandbox.
- When the first response data packet arrives on the NFLOG stream, the daemon thaws the sandbox. Because gVisor's network stack kept running while the guest was paused, it has already ACKed and buffered that packet.
- The agent reads the reply and continues.

Packet-header detection only works while the Sentry is running, so the relay keeps a fallback for hibernated sandboxes. With every reply, it writes a wake-up request to PostgreSQL due in 5 s, then deletes that row as soon as the sandbox's network stack acknowledges the whole response. A hibernated sandbox has no running network stack to ACK anything, so its row stays in PostgreSQL and the gateway wakes it after 5 s.

![Pausing a sandbox through the relay and gateway (before), and from packet headers in the node daemon (after).](hurry-up-and-wait-part-1/07-relay-before-after.svg)

You might expect pausing a sandbox mid-connection to break TCP. To test it, I delayed a 1 MB response by 2 s so the sandbox paused before delivery; the response arrived with zero retransmissions or timeouts. On a production canary worker, the daemon handled every model wait without touching the gateway, and replies reached agents slightly faster than before.

Two edge cases still limit this setup. Enabling TLS 1.3 on the relay connection broke wait detection: right after the handshake, a TLS 1.3 server sends session tickets, which looked like response data and thawed the sandbox early. I kept the relay link in plaintext because traffic stays on the private network and each rollout uses its own relay token. Also, the daemon skips pausing whenever a command sent through the gateway is running inside the sandbox, so a client like the orchestrator polling logs via the gateway every few seconds will keep the sandbox awake through every model wait.

### 4.4 Pausing against hibernating under memory pressure

To compare both strategies under pressure, I ran a load test on a 192 GB worker with 140 synthetic agents, each holding a 1.5 GiB heap through eight model waits (more memory in total than the worker had). In the first run, the node daemon paused waiting sandboxes, reclaimed pages to swap under pressure, and prefetched guest memory from the host before resuming. In the second run, it left waiting sandboxes running and hibernated them whenever memory ran short.

![Time to resume after each model wait in the 140-agent load test, pausing against hibernating.](hurry-up-and-wait-part-1/08-wake-times.svg)

Median wake time was nearly identical in both runs, but at p95 a sandbox took 14.2 s to resume under hibernation versus 0.13 s with pausing, with the tail coming from waits where a sandbox had been hibernated.

At our training rate of roughly 3.3 rollouts per second, the ~14 s of extra wake time per rollout under hibernation would keep an estimated 48 more sandboxes alive by Little's law, holding about 26 GiB of RAM (compared to roughly 1 GiB with pausing).

![Extra live sandboxes, and the memory they hold, caused by slow wakes and by slower tools.](hurry-up-and-wait-part-1/03-overhead-memory.svg)

Hibernation still wins for waits longer than about five minutes. If model calls came with an estimate of their duration, the node daemon could hibernate long waits immediately.

## 5. Open work and next steps

The service runs our training today, and outside environments that need kernel modules or systemd, gVisor has been pleasant to build on. Still, the codebase is halfway through a rewrite and has plenty of rough edges:

- Image reads rely on `nydusd`'s NBD mode, which upstream still marks experimental.
- A single `nydusd` process serves each image on a worker, so if it crashes, every rollout reading that image on that worker fails.
- `nydusd`'s readahead fetches two to four times more bytes than sandboxes actually read, adding load to the store node.
- If object storage goes down, reads of uncached chunks stall until it comes back.
- Hibernating a sandbox after large disk writes still takes tens of seconds, since the checkpoint includes everything the guest wrote.

There is also a long list of ideas I haven't tackled yet: speedups like [forking a sandbox](https://github.com/deeplethe/forkd) after setup or mid-rollout, wait-length prediction, cache warming, and memory deduplication; security and debugging tools like [syscall monitoring](https://gvisor.dev/docs/user_guide/runtimemonitor/), tamper-proof grading, [secret-injecting proxies](https://developers.cloudflare.com/changelog/post/2026-04-13-sandbox-outbound-workers-tls-auth/), egress allow-lists, [rollout replay](https://pypi.org/project/agentrr/), and [time-traveling workspaces](https://arxiv.org/abs/2605.22781); and hardware extensions like [GPU sandboxes](https://gvisor.dev/docs/user_guide/gpu/) and [microVM workers](https://primeintellect.ai/blog/prime-vm-sandbox).

In part 2, I'll write about running thousands of sandboxes at once, including moving parked sandboxes between workers and keeping model calls durable through crashes (much of which is already in the code). I also plan to write separately about creating and curating environments for our RL training.
