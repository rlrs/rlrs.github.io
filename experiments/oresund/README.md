# Øresund from Malmö

From the repository root, run `python3 -m http.server 8215 --bind 127.0.0.1` and open
[the light study](http://127.0.0.1:8215/experiments/oresund/). This runs the production
renderer with manual weather and UTC time. Try March 1, 2026 around 16:30 UTC for sunset,
then 17:20 for blue hour. The normal site build needs only the checked-in assets.

## Reference comparisons

- [Compare the first seconds of Swedrone’s bridge footage](http://127.0.0.1:8215/experiments/oresund/?compare=bridge)
  with the sunset simulation. Watch the water away from the glare, the pier shadows
  and how quickly individual bright flecks disappear. The drone is moving and the
  sun and lens angles differ.
- [Compare with Rungsted Havn](http://127.0.0.1:8215/experiments/oresund/?compare=harbour).
  The simulation starts at the current time with a snapshot of bridge weather.
  Press play on the camera. The harbour sits farther north on the opposite shore,
  sheltered by a breakwater. Use it to judge overcast light and haze. The camera
  menu also offers time lapses.

These views crop the panorama to fit beside a 16:9 player. Only the comparison
pages load the external players. The public homepage never fetches footage.

For a rough texture check, compare 60 frames around 30 fps from the start of
[Swedrone’s video](https://commons.wikimedia.org/wiki/File:Öresund_Bridge_Sweden_Denmark.webm)
(480p, starting at 1 s) with 60 frames of the default sunset preview scaled to
854 × 238. Subtract a Gaussian blur (σ = 4 px) from each grayscale frame.
The standard deviation of this residual measures local contrast. Compare the
correlation of the residuals three frames apart for short-term persistence.
The reference patches were x=130–289, y=345–400 in the water and x=610–719,
y=341–447 at the edge of the reflection. The corresponding render patches were
x=90–299, y=180–233 and x=452–489, y=182–233. These measurements depend on crop,
exposure and compression. They are tuning aids for this shot.

## What changes

The homepage samples [Open-Meteo](https://open-meteo.com/en/docs) over the water at
55.57° N, 12.89° E from the visitor's browser, with a 15-minute local cache. No visitor
coordinates are requested. The model fields control cloud density, extinction, surface
roughness and wind direction. Humidity and low cloud cover soften the horizon and
suppress fine cloud detail under a low ceiling. Winds at 925 and 850 hPa move
the volume at different speeds and directions. Surface wind is the fallback. If the request fails, astronomical time continues with
moderate cloud and wind. Check the [free API terms](https://open-meteo.com/en/terms)
if traffic grows or the site becomes commercial.

A worker redraws the lighting each minute. It estimates the view direction from the
photo geotag and the [bridge location](https://en.wikipedia.org/wiki/Øresund_Bridge).
The apparent height of the [203.5 m towers](https://www.oresundsbron.com/en/about-oresundsbron/about-us/facts-about-oresundsbron/bridge-pylons-and-cable-stays)
sets the approximate focal length. Sun and moon coordinates use low-order orbital
terms with refraction and lunar parallax. The viewing direction and exposure are
estimates. The [white tower lights](https://www.oresundsbron.com/en/about-oresundsbron/about-us/facts-about-oresundsbron/the-pylon-lighting)
follow twilight without special event colors.

WebGL2 draws three passes while the scene is visible.

- The ocean pass synthesizes 64 directional gravity waves on a 128 × 128 periodic grid.
  Two render targets store the heights and slopes of the same wave trains.
  The final pass draws a displaced grid from far to near so nearer crests can
  hide troughs. It filters the short waves separately and estimates the width
  of solar glints across a pixel. Streetlights and tower reflections sample the
  moving surface. The phone grid has 113 columns and 144 water strips, compared
  with 225 columns and 224 strips on desktop.
- The cloud pass marches up to 18 samples through a 3D noise volume, with two extra
  density probes toward the sun for self-shadowing. Reuse this light and opacity map
  for a quarter second. The base cloud photograph supplies finer texture.
- The final pass combines the fields, lights and illustrative traffic. Interpolated
  coordinates move the sun or moon between worker updates. The bridge mask keeps the
  sky behind the bridge and cables. Four traffic lanes follow a fitted vertical
  curve and use perspective to project road distances. Cars, trucks, lamp spacing
  and speeds are illustrative. Use the [night view](http://127.0.0.1:8215/experiments/oresund/?light=night)
  to check the headlights and reflections.

The renderer targets 30 frames per second and crops the drawing buffer to the visible
part of the panorama. At phone widths it caps the buffer height at 384 pixels. After
two seconds of sustained slow rendering it scales both dimensions to 75%, then lowers
the target to 20 fps if needed. Pause stops motion. Reduced motion,
data saver and missing WebGL2 start with the worker's still render. Without worker
canvas support or JavaScript the page shows a daytime WebP. The cloud shapes,
wave texture and vehicles are simulated, independent of actual satellite or traffic imagery.

## Rebuilding the texture

Use Node with `sharp` (tested with 0.35.6). Supply the original files in order.

1. [Øresund Bridge - Øresund](https://commons.wikimedia.org/wiki/File:Øresund_Bridge_-_Øresund.jpg)
   by Nikos Roussos, [CC BY-SA 2.0](https://creativecommons.org/licenses/by-sa/2.0/).
   The crop, extracted bridge silhouette, relighting, reflections, composite images and
   rendered scene are distributed under the same license.
2. [Belfast Sunset (Pure Sky)](https://polyhaven.com/a/belfast_sunset_puresky),
   Dimitrios Savva, Greg Zaal and Jarod Guest, CC0. Use the
   [8192 × 4096 tonemapped JPEG](https://dl.polyhaven.org/file/ph-assets/HDRIs/extra/Tonemapped%20JPG/belfast_sunset_puresky.jpg).
3. [Oresund bridge (Unsplash)](https://commons.wikimedia.org/wiki/File:Oresund_bridge_(Unsplash).jpg)
   by Cristina Munteanu, CC0. The water below the bridge provides the wave texture.

```sh
node experiments/oresund/bake.cjs bridge.jpg sky.jpg water.jpg
```

The first 600 rows of `static/img/sound.webp` hold cloud and wave intensities. The
last 252 rows hold the bridge mask. The 1440 × 400 poster uses the still renderer
at 2026-06-19 10:00 UTC, 54% cover, 32 km visibility, 22 km/h wind and no rain.
