;(async () => {
  const view = document.querySelector('.sound-view')
  const canvas = view.querySelector('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx || !window.Worker || !window.OffscreenCanvas || !window.createImageBitmap || !window.ResizeObserver || !window.IntersectionObserver) return

  let active = false, timer, worker, animate, forecast, source
  let weather, nextFetch = 0, pending = false, dirty = false

  // Keep the module graph off the page load path. Fetch the atlas in
  // parallel with the shaders and weather, only for a visible hero.
  async function start() {
    worker = new Worker('/static/sound-render.js')
    worker.onmessage = present
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches || navigator.connection?.saveData
    const motion = still ? null : import('./sound-motion.js').catch(() => null)
    const atlas = fetch('/static/img/sound.webp',{priority:'low'}).then(r => {
      if (!r.ok) throw new Error('Panorama unavailable')
      return r.blob()
    })
    const conditions = import('./sound-weather.js').then(module => {
      forecast = module
      refreshWeather()
    })
    const [image, renderer] = await Promise.all([atlas, motion, conditions])
    source = image
    animate = renderer?.motion(view)
    if (animate) view.addEventListener('webglcontextlost', () => { animate = null; update() }, true)
    pending = false
    update()
  }

  function refreshWeather() {
    nextFetch = Date.now()+forecast.ttl
    forecast.conditions().then(cached => {
      const data = cached?.data
      if (cached) nextFetch = cached.time+forecast.ttl
      if (weather === data) return
      weather = data
      update()
    })
  }

  function update() {
    clearTimeout(timer)
    if (!active || document.hidden) return
    if (pending) { dirty = true; return }
    dirty = false
    pending = true
    if (!worker) {
      // The poster remains visible if initialization fails.
      start().catch(() => worker?.terminate())
      return
    }
    if (Date.now()>=nextFetch) refreshWeather()
    // Integer atlas dimensions at every resolution, capped at the source size.
    const size = Math.max(view.clientWidth,view.clientHeight*3.6)*devicePixelRatio
    const width = Math.min(view.clientWidth<760 ? 1440 : 2160,180*Math.ceil(size/180))
    worker.postMessage({time:Date.now(),weather:weather || forecast.fallback,width,animate:!!animate,source})
    source = undefined
  }

  function present({data:{image,params}}) {
    pending = false
    if (animate) {
      canvas.hidden = true
      animate(image,params)
    } else {
      canvas.width = image.width
      canvas.height = image.height
      ctx.drawImage(image,0,0)
      canvas.hidden = false
    }
    image.close()
    const poster = view.querySelector("img")
    if (!view.classList.contains('ready')) {
      requestAnimationFrame(() => view.classList.add('ready'))
      if (poster && !poster.hidden) setTimeout(() => { poster.hidden = true }, 400)
    } else if (poster) {
      poster.hidden = true
    }
    if (dirty) update()
    else timer = setTimeout(update,60000)
  }
  // Let the poster, styles and fonts finish before spending bandwidth on motion.
  if (document.readyState !== 'complete') await new Promise(resolve => window.addEventListener('load',resolve,{once:true}))
  document.addEventListener('visibilitychange',update)
  new IntersectionObserver(([entry]) => {
    active = entry.isIntersecting
    update()
  }).observe(view)
  new ResizeObserver(update).observe(view)
})()
