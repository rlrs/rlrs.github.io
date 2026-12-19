// Fixed telephoto view from Malmö. Coordinates below are in the 1440 × 400 crop.
// All image processing stays in this worker, including decoding the texture atlas.
const rad = Math.PI / 180
const sin = x => Math.sin(x * rad)
const cos = x => Math.cos(x * rad)
const clamp = x => Math.min(1, Math.max(0, x))
const mix = (a, b, t) => a + (b - a) * t
const blend = (a, b, t) => a.map((v, i) => mix(v, b[i], t))
const lat = 55.583555, lon = 12.929895
// Bearing to the high span, offset for its centre at x=671. Effective focal
// length from the angular height of the 203.5 m towers at ~5.2 km.
const bearing = 270 + Math.atan2(55.57056-lat, (lon-12.84944)*cos(lat))/rad
const focal = 3900

function sky(time) {
  const d = time / 86400000 - 10957.5 // days since J2000 noon UTC
  const ob = 23.439 - .00000036*d
  const sidereal = 280.460618 + 360.985647366*d + lon
  function project(lambda, beta, parallax) {
    const a = cos(beta)*cos(lambda)
    const b = cos(ob)*cos(beta)*sin(lambda) - sin(ob)*sin(beta)
    const c = sin(ob)*cos(beta)*sin(lambda) + cos(ob)*sin(beta)
    const west = a*sin(sidereal) - b*cos(sidereal)
    const equator = a*cos(sidereal) + b*sin(sidereal)
    const north = c*cos(lat) - equator*sin(lat)
    const altitude = Math.asin(c*sin(lat) + equator*cos(lat))/rad
    const el = altitude - parallax*cos(altitude)
    const az = Math.atan2(-west, north)/rad
    const delta = (az-bearing)*rad
    const altitudeForRefraction = Math.max(-1,el)
    const refraction = 1.02 / Math.tan((altitudeForRefraction+10.3/(altitudeForRefraction+5.11))*rad) / 60
    return {el, az, x:671+focal*Math.tan(delta),
      y:240-focal*Math.tan((el+refraction)*rad)/Math.cos(delta),
      visible: cos(az-bearing)>.94 && el> -1 && el<10}
  }
  const g = 357.529 + .98560028*d
  const solar = 280.459 + .98564736*d + 1.915*sin(g) + .020*sin(2*g)
  const sun = project(solar, 0, 0)
  // Leading lunar longitude and latitude terms, including evection and variation.
  const l = 218.316 + 13.176396*d, m = 134.963 + 13.064993*d
  const f = 93.272 + 13.229350*d, e = 297.850 + 12.190749*d
  const lunar = l + 6.289*sin(m) + 1.274*sin(2*e-m) + .658*sin(2*e)
    + .214*sin(2*m) - .186*sin(g) - .114*sin(2*f)
  const beta = 5.128*sin(f) + .280*sin(m+f) + .277*sin(m-f) + .173*sin(2*e-f)
  const moon = project(lunar, beta, .951 + .052*cos(m))
  moon.lit = (1-cos(lunar-solar)*cos(beta))/2
  // Sun direction in the local tangent plane sets the crescent's orientation.
  moon.dx = cos(sun.el)*sin(sun.az-moon.az)
  moon.dy = sin(moon.el)*cos(sun.el)*cos(sun.az-moon.az) - cos(moon.el)*sin(sun.el)
  return {sun, moon}
}

// Solar elevation, upper sky, horizon, deep water. Interpolate through both twilights.
const stops = [
  [-12,[10,20,39],[62,69,87],[8,19,32]],
  [-6,[37,62,107],[181,137,135],[22,40,67]],
  [-2,[117,121,161],[255,157,94],[46,66,92]],
  [1,[169,168,190],[255,204,143],[62,87,105]],
  [7,[143,182,214],[253,231,203],[52,93,119]],
  [25,[95,159,209],[220,235,239],[36,89,116]]
]
function palette(sun, moon, cover, mist, stratus) {
  const alt = Math.max(-12, Math.min(25,sun.el))
  const i = stops.findIndex((s,i) => i && s[0]>=alt)
  const a = stops[i-1], b = stops[i], t = (alt-a[0])/(b[0]-a[0])
  const day = clamp((alt+10)/16)
  const light = clamp((alt+7)/10)
  const away = clamp((1-cos(sun.az-bearing))*.55)
  const grey = cover**2
  const moonlight = clamp(sin(moon.el)*3)*moon.lit*(1-day)*(1-cover)
  const grade = (index, night, overcast) => blend(blend(a[index],b[index],t),
    blend(night,overcast,day),grey).map(v => v + moonlight*16)
  const zenith = grade(1,[23,29,44],[146,158,171])
  const horizon = blend(grade(2,[80,73,73],[216,219,218]),
    blend([38,51,78],[210,225,237],light),away*(1-grey))
  const deep = grade(3,[15,24,36],[72,94,105])
  // Under low stratus the camera exposes for the water and sky together.
  // The sky brightens through twilight while the horizon loses its warm band.
  const ceiling = blend([48,57,74],[199,205,212],clamp((alt+9)/8))
  const veil = blend(ceiling,[226,229,226],.10+.12*light)
  // Fog scatters skylight even under a clear sky. At long path lengths the
  // neutral airlight dominates both the horizon and the distant water.
  const fog = mist*mist*(3-2*mist)
  const diffuse = blend([36,43,56],[198,204,208],clamp((alt+9)/11))
  const fogHorizon = blend(diffuse,[224,223,218],.08+.21*day)
  const fogSea = blend([16,25,36],[79,99,112],clamp((alt+10)/12))
  return {
    top:blend(blend(zenith,ceiling,stratus),diffuse,fog),
    horizon:blend(blend(horizon,veil,stratus),fogHorizon,fog),
    deep:blend(blend(deep,blend([17,28,40],[76,99,107],clamp((alt+9)/9)),stratus),fogSea,fog),
    day,light
  }
}

function draw(ctx, data, time, weather, animate) {
  const {sun, moon} = sky(time)
  const cover = weather.cloud_cover/100
  // The model's surface visibility can remain high underneath a low deck.
  // Use near-saturation and low cloud as cues, without treating either as fog.
  const moisture = clamp(((weather.relative_humidity_2m ?? 72)-78)/18)
  const low = clamp((weather.cloud_cover_low ?? 0)/100)
  const stratus = clamp((cover-.48)/.45)*Math.max(moisture,low*.85)
  const mist = Math.max(.42*stratus,clamp(1-weather.visibility/12000),clamp(weather.precipitation*.28))
  const wind = clamp(weather.wind_speed_10m/45)
  const {top,horizon,deep,day,light} = palette(sun, moon, cover, mist, stratus)
  const w = ctx.canvas.width, h = ctx.canvas.height, scale = w/1440
  const frame = ctx.createImageData(w,h), out = frame.data
  const body = sun.visible ? sun : moon
  const solar = body===sun
  const elevation = clamp((240-body.y)/190)
  const horizonFade = clamp((258-body.y)/36)
  const power = body.visible ? (1-mist)**2*(1-cover**3)*(solar ? 1 : moon.lit*(1-light)*.55) : 0
  const scatter = power*horizonFade*horizonFade*(3-2*horizonFade)
  const backlit = clamp(scatter*1.35)*light*clamp((2000-Math.abs(body.x-720))/1200)
  const core = solar ? blend([1,.84,.49],[1,1,.96],Math.sqrt(elevation)) : [.76,.87,1]
  const future = sky(time+60000)
  const next = solar ? future.sun : future.moon
  const side = sin(sun.az-bearing)
  const direct = (1-cover)*clamp(sin(sun.el)*7)*day
  const tint = solar ? blend([1,.48,.21],[1,.85,.58],elevation) : [.77,.88,1]
  const textureStrength = (.15+.85*day)*(1-.8*mist)*
    (.025+1.65*cover-.96*cover*cover)*(1-.87*stratus)
  const depth = new Float32Array(w)
  for (let x=0;x<w;x++) {
    const km = 1.7 + 7*(x/w)**1.55
    depth[x] = Math.exp(-km*(3/Math.max(.15,weather.visibility/1000)+.16*weather.precipitation+.18*stratus))
  }
  const air = blend([5,12,22],[41,56,66],day)
  const haze = blend(air,horizon,.85+.14*mist)
  const roughness = (.26+wind*.65+mist*.3)*(.4+.6*day)
  for (let row=0; row<h; row++) {
    const y = row/scale, water = y>=240
    const z = water ? (y-240)/160 : y/240
    const base = water ? blend(horizon,deep,.32+.56*Math.sqrt(z)) : blend(top,horizon,z**1.65)
    const contrast = water ? roughness*(.47+.5*z)*(1-mist*(1-z)**5) : textureStrength*(1-.36*z*z)
    if (water) {
      // The unlit water outside the solar path stays dark in a backlit shot.
      const tone = .90-.30*backlit
      const exposure = mix(1,tone,(.55+.45*z)*(1-mist)*day)
      const distanceFog = mist**2*Math.exp(-z*5)
      for (let k=0;k<3;k++) base[k] = mix(base[k]*exposure,horizon[k],distanceFog)
    }
    const wet = clamp((y-233)/7)
    const dy = y-body.y
    const spread = 14+z*(26+90*wind)
    for (let col=0; col<w; col++) {
      const j = (row*w+col)*4
      const tex = data[j]-128
      const mask = !water && y>=72 ? data[j+4*w*(h-Math.round(72*scale))]/255 : 0
      let shine = 0, disc = 0, centre = 0
      if (power && !animate) {
        const dx = col/scale-body.x
        const r2 = dx*dx+dy*dy
        if (water) {
          const facet = Math.max(0,tex+12)
          shine = scatter*facet*facet*.13/(1+(dx/spread)**2)
        } else {
          const radius = Math.hypot(dx,dy*(1+.14*(1-elevation)))
          const lit = solar || dx*moon.dx+dy*moon.dy+(2*moon.lit-1)*Math.sqrt(Math.max(0,324-r2))>0
          disc = lit ? clamp((19-radius)/2)*clamp(power*1.24) : 0
          centre = .07*clamp((18-radius)/10)
          shine = 255*scatter*((solar ? .43 : .08)/(1+r2/1850)+.075/(1+r2/24000))
        }
      }
      const detail = tex*contrast*(animate && water ? .88*(1-z)**6+.12 : 1)
      // Resolve the lit and shaded edges of each shaft from the silhouette.
      // Pier bases darken through the splash zone; undersides stay in shadow.
      let concrete = 0
      if (mask>.2 && day>.01) {
        const offset = j+4*w*(h-Math.round(72*scale))
        const size = Math.max(1,Math.round(scale*(col<w*.35 ? 4 : 2)))
        const left = col<size ? mask : data[offset-size*4]/255
        const right = col>=w-size ? mask : data[offset+size*4]/255
        const normal = left-right
        const overhang = data[offset-size*4*w]/255
        const rim = Math.max(0,side*normal)
        concrete = depth[col]*day*(9+normal*6+direct*(42*rim+16*(1-overhang))-wet*21)
      }
      for(let k=0;k<3;k++) {
        let value = base[k]+detail
        if (shine) value += shine*tint[k]*(water ? 1 : 1-.77*value/255)
        if (disc) value = mix(value,Math.max(value,255*(core[k]+centre)),disc)
        // In fog, distant structures fade into the sky at their own height.
        const bridge = mix(mix(haze[k],base[k],mist),air[k],depth[col])
        out[j+k] = mix(value,bridge+concrete,mask)
      }
      out[j+3] = 255
    }
  }
  ctx.putImageData(frame,0,0)
  if (light<1) lamps(ctx,scale,depth,1-light,animate)
  const angle = (weather.wind_direction_10m ?? 235)+180-bearing
  // Separate winds near cloud base and top, in camera-relative km/s.
  function aloft(level) {
    const speed = weather['wind_speed_'+level] ?? weather.wind_speed_10m
    const direction = weather['wind_direction_'+level]
    const az = direction == null ? angle : direction+180-bearing
    return [sin(az)*speed/3600,cos(az)*speed/3600]
  }
  const delta = sun.az-bearing
  return {wind,cover,mist,
    disc:[body.x,body.y,power,solar ? 1 : 0],
    velocity:[(next.x-body.x)/60,(next.y-body.y)/60],
    phase:[moon.dx,moon.dy,2*moon.lit-1],
    sun:[cos(sun.el)*sin(delta),sin(sun.el),cos(sun.el)*cos(delta)],
    daylight:light,visibility:depth[Math.floor(w*.4)],
    flow:[sin(angle),cos(angle)], tint,
    lower:aloft('925hPa'),upper:aloft('850hPa'),
    cloud:textureStrength,stratus}

}

function lamps(ctx, scale, depth, strength, animate) {
  ctx.save()
  ctx.scale(scale,scale)
  ctx.globalCompositeOperation = 'lighter'
  function point(x,y,r,color,alpha) {
    ctx.globalAlpha = strength*alpha*depth[Math.floor(x*scale)]
    const g = ctx.createRadialGradient(x,y,0,x,y,r*6)
    g.addColorStop(0,color)
    g.addColorStop(.14,color+'b0')
    g.addColorStop(.28,color+'28')
    g.addColorStop(1,color+'00')
    ctx.fillStyle = g
    ctx.fillRect(x-6*r,y-6*r,r*12,r*12)
  }
  // The pylons normally have white architectural lighting. A narrow bright
  // face and a broader falloff leave the sides of each shaft in shadow.
  for(const [x,top,deck] of [[617,83,187],[640,83,188],[705,99,191],[726,99,193]]) {
    const illumination = strength*depth[Math.floor(x*scale)]
    ctx.globalAlpha = illumination
    const light = ctx.createLinearGradient(x,top,x,deck)
    light.addColorStop(0,'#738294')
    light.addColorStop(.68,'#bfc9cc')
    light.addColorStop(1,'#e1ddc6')
    ctx.fillStyle = light
    ctx.beginPath()
    ctx.moveTo(x-.8,top)
    ctx.lineTo(x+.7,top)
    ctx.lineTo(x+.5,deck)
    ctx.lineTo(x-3.1,deck)
    ctx.fill()
    for(let i=0;i<18;i++) point(x,top+(deck-top)*i/18,2.7,'#adcbff',.052)
    point(x,top-.5,1.8,'#ff331e',1)
    point(x,deck,2.5,'#fff6d8',.8)
    if (animate) continue
    for(let i=0;i<100;i++) {
      const dx = sin(i*i*53+x)*(.5+i*.14)
      point(x+dx,242+i*1.35,1.7,'#c9ddff',.32*(1-i/110)*Math.abs(sin(x*i)))
    }
  }
  // Same projective station and vertical curve as the traffic shader.
  for(let station=36; station<6500; station+=51) {
    const x = station/(2.12+station/1660)
    const scale = 1-x/1660
    const curve = Math.max(0,Math.min(x-520,320))
    const deck = 171.2+.021*x+.0805*(curve*curve/640+Math.max(0,x-840))-.025*Math.max(0,x-995)
    const y = deck-12*scale
    const r = 1.18*scale+.24
    const fade = clamp((1090-x)/205)
    point(x,y,r,'#ffd9a1',fade*(.58+.1*sin(station)))
    if (animate) continue
    for(let i=1;i<=38;i++) {
      const drift = sin(731*x+i*i*1738)*i*.4
      point(x+drift,241+i*3.4,r,'#ffc386',.22*(1-i/39)*Math.abs(sin(x+i*713)))
    }
  }
  // Scattered lights on the far shore.
  for(let i=0;i<120;i++) {
    const x = 1190 + 240*Math.abs(sin(i*47))
    point(x,237+sin(i*137)*1.5,.9,'#ffb56f',.36)
  }
  ctx.restore()
}

let atlas, sourceBlob, noiseSent = false
self.onmessage = async ({data:{time, weather, width, animate, source}}) => {
  const h = width*5/18
  if (!atlas || atlas.ctx.canvas.width!==width) {
    // The homepage sends the compressed atlas once. Standalone previews load it here.
    sourceBlob ??= source || await (await fetch('img/sound.webp')).blob()
    const bitmap = await createImageBitmap(sourceBlob)
    const canvas = new OffscreenCanvas(width,width*71/180)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(bitmap,0,0,width,canvas.height)
    bitmap.close()
    const {data} = ctx.getImageData(0,0,width,canvas.height)
    canvas.height = h
    atlas = {ctx,data}
  }
  const params = draw(atlas.ctx,atlas.data,time,weather,animate)
  const image = atlas.ctx.canvas.transferToImageBitmap()
  if (!animate) return self.postMessage({image},[image])
  if (!atlas.sent) {
    // R holds wave and cloud luminance. G is the bridge mask above the
    // horizon and its broken reflection below, sampled from the actual piers.
    const detail = new Uint8Array(width*h*2)
    const start = width*Math.round(72*width/1440)
    for (let i=0;i<width*h;i++) {
      detail[i*2] = atlas.data[4*i]
      if (i>=start && i<width*h*.6) detail[i*2+1] = atlas.data[4*(width*h+i-start)]
    }
    const horizon = Math.round(h*.6)
    for (let y=horizon;y<h;y++) {
      const z = (y-horizon)/(h-horizon)
      const row = horizon-Math.round((6+72*z)*width/1440)
      for (let x=0;x<width;x++) {
        const extent = Math.max(0,1-x/(width*.82))
        const fade = Math.exp(-z*(4+9*(1-extent)))
        detail[(y*width+x)*2+1] = detail[(row*width+x)*2+1]*fade*extent
      }
    }
    atlas.sent = true
    params.detail = detail
    const transfer = [image,detail.buffer]
    if (!noiseSent) {
      params.noise = cloudNoise()
      transfer.push(params.noise.buffer)
      noiseSent = true
    }
    self.postMessage({image,params},transfer)
  } else self.postMessage({image,params},[image])
}

// Periodic fractal noise for the cloud pass. Build once, off the UI thread.
function cloudNoise() {
  const size = 64
  const sum = new Float32Array(size**3)
  let seed = 907
  for (let n=4; n<=size; n*=2) {
    const lattice = new Float32Array(n**3)
    for (let i=0;i<lattice.length;i++) {
      seed = Math.imul(1664525,seed)+1013904223|0
      lattice[i] = seed/2147483648
    }
    const weight = .29*(4/n)**.74
    const fraction = Array.from({length:size},(_,i) => {
      const t = i*n/size%1
      return t*t*(3-2*t)
    })
    for(let i=0;i<sum.length;i++) {
      const x = i%64, y = (i>>6)%64, z = i>>12
      const u = x*n>>6, v = y*n>>6, w = z*n>>6
      const x1 = (u+1)%n, y1 = (v+1)%n, z1 = (w+1)%n
      const a = n*(v+n*w), b = n*(y1+n*w), c = n*(v+n*z1), d = n*(y1+n*z1)
      const fx = fraction[x], fy = fraction[y]
      sum[i] += weight*mix(
        mix(mix(lattice[a+u],lattice[a+x1],fx),mix(lattice[b+u],lattice[b+x1],fx),fy),
        mix(mix(lattice[c+u],lattice[c+x1],fx),mix(lattice[d+u],lattice[d+x1],fx),fy),fraction[z])
    }
  }
  return Uint8Array.from(sum,x=>255*clamp(.5+x))
}
