import {ocean, clouds, spectrum} from './sound-fields.js'

// The still underneath also covers disabled or lost graphics contexts.
const vertex = `#version 300 es
out vec2 uv;
uniform float crop;
void main(){
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = vec2(.5+(p.x-.5)*crop,1.-p.y);
  gl_Position = vec4(p*2.-1.,0.,1.);
}`

// A projected grid in camera space. The first strip covers the sky. Water
// strips draw from far to near so nearer crests occlude distant troughs.
const surface = `#version 300 es
uniform sampler2D elevation;
uniform float wind, crop;
uniform vec2 flow;
uniform int columns, rows;
out vec2 uv, seaPoint;

void main() {
  int row = gl_VertexID / columns;
  float x = float(gl_VertexID % columns)/float(columns-1);
  float z = float(row-1)*1.12/float(rows);
  float u = .5+(x-.5)*crop;
  float y = row == 0 ? 0. : .6+.4*z;
  float distanceM = 120./(max(z,0.)+.24);
  vec2 world = vec2((u-.5)*distanceM*.369,distanceM);
  seaPoint = vec2(dot(world,vec2(flow.y,-flow.x)),dot(world,flow));
  if (row>1) {
    // Mip filtering suppresses far-field geometry smaller than a grid cell.
    // Adjacent rows get farther apart with distance. Sample only heights
    // resolvable by both axes of this mesh, independent of screen resolution.
    float dx = distanceM*.369*crop/float(columns-1);
    float dz = distanceM*1.12/((z+.24)*float(rows));
    float footprint = max(dx,dz);
    float lod = max(0.,log2(128.*footprint/46.));
    float h = textureLod(elevation,seaPoint/46.,lod).r-.5;
    float small = textureLod(elevation,seaPoint/10.,lod+2.2).g-.5;
    float metres = (h+.16*small)*(.055+.33*wind);
    y -= metres*(9.75/distanceM)*smoothstep(0.,.26,z);
  }
  uv = vec2(u,y);
  gl_Position = vec4(x*2.-1.,1.-y*2.,0.,1.);
}`

function grid(gl, columns, rows) {
  // 65535 is WebGL2's fixed primitive restart index for UNSIGNED_SHORT.
  const indices = new Uint16Array((columns*2+1)*(rows+1))
  let j = 0
  for (let y=0;y<=rows;y++) {
    for (let x=0;x<columns;x++) {
      indices[j++] = y*columns+x
      indices[j++] = (y+1)*columns+x
    }
    indices[j++] = 65535
  }
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,gl.createBuffer())
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,indices,gl.STATIC_DRAW)
  return indices.length
}

const fragment = `#version 300 es
precision highp float;
in vec2 uv, seaPoint;
out vec4 pixel;
uniform sampler2D plate, detail;
uniform float time, wind, daylight, cloud, visibility;
uniform vec2 flow, drift;
uniform vec4 disc;
uniform vec3 phase;
uniform vec3 tint;
const vec2 size = vec2(1440.,400.);

uniform sampler2D slopes, atmosphere;
uniform float cover, mist, stratus;
uniform vec3 sun;


// Blend independently offset patches on a triangular lattice. The offsets
// stay anchored to the water, so no full wave train repeats across the frame.
vec2 patchOffset(vec2 cell) {
  vec3 hash = fract(cell.xyx*vec3(.1031,.1030,.0973));
  hash += dot(hash,hash.yzx+33.33);
  return fract((hash.xx+hash.yz)*hash.zy);
}

vec2 shortWaves(vec2 coord, float lod) {
  vec2 grid = vec2(coord.x-.57735*coord.y,1.1547*coord.y)*1.6;
  vec2 cell = floor(grid);
  vec2 f = fract(grid);
  float upper = step(1.,f.x+f.y);
  vec3 weight = vec3(abs(1.-f.x-f.y),mix(f,1.-f.yx,upper));
  weight *= weight*(3.-2.*weight);
  weight *= inversesqrt(dot(weight,weight));
  vec2 a = textureLod(slopes,coord+patchOffset(cell+upper),lod).ba-.5;
  vec2 b = textureLod(slopes,coord+patchOffset(cell+vec2(1.,0.)),lod).ba-.5;
  vec2 c = textureLod(slopes,coord+patchOffset(cell+vec2(0.,1.)),lod).ba-.5;
  return a*weight.x+b*weight.y+c*weight.z;
}

vec3 sea(vec2 p) {
  float z = (p.y-240.)/160.;
  float resolved = smoothstep(.015,.42,z);
  // Filter from the undisturbed footprint. Derivatives of individual
  // projected triangles otherwise draw their edges into the wave texture.
  float footprint = max(.001,fwidth(p.x));
  float lod = log2(footprint/(z+.24));
  vec2 swell = textureLod(slopes,seaPoint/46.,max(0.,2.*lod+.7)).rg-.5;
  vec2 eye = vec2(dot(seaPoint,vec2(flow.y,flow.x)),dot(seaPoint,vec2(-flow.x,flow.y)));
  // Compress lateral perspective as well as depth. Using the full lateral
  // extent here fans the repeated wind waves into long diagonal streaks.
  vec2 face = vec2(eye.x*1.58*pow(100./eye.y,.76),38.*log(eye.y*.01));
  vec2 local = vec2(dot(face,vec2(flow.y,-flow.x)),dot(face,flow));
  // An oblique long swell bends the short crests. Blend two unrelated
  // footprints to keep the 10 m texture's tile boundaries out of the picture.
  mat2 rotate = mat2(.796,-.605,.605,.796);
  vec2 crossSea = transpose(rotate)*(textureLod(slopes,rotate*local/37.,max(0.,lod)).rg-.5);
  vec2 warped = local+.47*crossSea+.20*swell;
  vec2 chop = shortWaves(warped/10.,max(0.,lod+.57));
  vec2 rippleUV = (rotate*(local-.35*crossSea)+vec2(.13,-.36)*time)/5.7;
  vec2 ripples = transpose(rotate)*shortWaves(rippleUV,max(0.,lod+1.05));
  float rough = clamp(.93+.52*crossSea.y+.47*swell.y,.58,1.26);
  vec2 slope = .42*swell+.43*crossSea+rough*(.73*chop+.78*ripples);
  float steep = .28+.71*wind;
  float along = dot(slope,vec2(-flow.x,flow.y))*steep;
  float across = dot(slope,vec2(flow.y,flow.x))*steep;
  float ripple = (along+.38*across)*smoothstep(.0,.13,z);
  vec2 offset = vec2(across,along)*vec2(35.,12.)*smoothstep(.0,.24,z);
  vec2 sampleUV = (p+offset)/size;
  vec3 c = texture(plate,sampleUV).rgb;

  // Tilt each facet's reflected sky ray by twice the local normal angle.
  // Steeper facets face the camera and show more of the dark water beneath.
  float fresnel = clamp(.48-1.6*ripple,0.,1.);
  vec2 skyUV = vec2(uv.x+across*.13,.87-z*.45-ripple);
  vec3 sky = texture(atmosphere,clamp(skyUV,.001,.999)).rgb;
  float brightness = .32+.68*daylight;
  float attenuation = 1.-mist*(1.-smoothstep(0.,.75,z));
  float shade = (sky.g-.48*sky.r)*.19;
  float shelter = 1.-.39*stratus;
  float detailLight = (fresnel-.48)*(.119+.125*z)*shelter+shade;
  float crest = smoothstep(.20,.58,abs(chop.y)+.58*abs(ripples.x)+.29*abs(swell.y));
  vec2 pattern = texture(detail,sampleUV).rg;
  float grain = dot(ripples,vec2(.8,.62)) + .07*(pattern.r-.5);
  float pier = texture(detail,sampleUV+vec2((ripples.x+chop.y)*.18*z,0.)).g;
  c *= 1.-(.13*pattern.g+.15*pier)*visibility*exp(-z*6.);
  detailLight += (.072+.081*wind)*grain*shelter;
  c += brightness*attenuation*(detailLight+crest*resolved*wind*.105);

  if(daylight<1. && p.x<1120.) {
    // Reflect the same light positions as the worker. Broken glints follow
    // individual wave faces instead of staying attached to the background.
    float distortion = (across+.46*grain)*(14.+108.*z);
    float x = p.x+distortion;
    float scale = 1.-x/1660.;
    float station = 2.12*x/scale;
    float gap = abs(fract((station-36.)/51.+.5)-.5)*51.*scale*scale/2.12;
    float radius = 1.1+3.*z;
    float flash = exp(-24.*abs(along+.48*grain));
    float path = exp(-gap*gap/(radius*radius));
    float fade = (1.-daylight)*pow(visibility,.46+p.x*.001);
    float opening = 1.-.86*max(pattern.g,pier);
    float lamp = 36.+51.*floor((station-36.)/51.+.5);
    float incandescent = fade*opening*path*exp(-z*5.)*(.028+.32*flash)*(.85+.24*sin(lamp));
    c += vec3(1.,.72,.44)*incandescent*(1.-smoothstep(600.,1060.,p.x));
    vec4 delta = (x-vec4(617.,640.,705.,726.))/(2.2+6.*z);
    float towers = dot(exp(-delta*delta),vec4(1.));
    c += vec3(.75,.85,1.)*fade*towers*(.15+.68*flash)*exp(-z*2.7);
  }
  if(disc.z>.001) {
    vec2 center = disc.xy/vec2(size.x,240.);
    float transmission = (1.-.94*texture(atmosphere,clamp(center,.001,.999)).r)
                       * (1.-smoothstep(222.,258.,disc.y));
    // A broad soft reflection surrounds the much narrower saturated path.
    float dx = (p.x-disc.x)/(22.+z*(49.+101.*wind));
    float specular = exp(-dx*dx*.94)*disc.z*transmission;
    float facet = 1.05*across + .43*along + .10*dx + grain*.48;
    // Integrate over the pixel footprint. Preserve the energy of a bright
    // reflection when the glitter is too small to resolve individually.
    vec2 gradient = vec2(dFdx(facet),dFdy(facet));
    float variance = 1.+min(5.,40.*dot(gradient,gradient));
    float glint = exp(-facet*facet*390./variance)*inversesqrt(variance);
    float shoulder = 1./(1.+dx*dx*2.);
    c += tint*disc.z*transmission*shoulder*.16;
    c += tint*specular*(.064+glint*.71);
  }
  return c;
}

// Reference pixels, fitted to the upper deck in the undistorted bridge mask.
// A parabolic crest connects the two approach grades.
float roadHeight(float x) {
  float curve = clamp(x-520.,0.,320.);
  return 171.2+.021*x+.0805*(curve*curve/640.+max(0.,x-840.))
       -.025*max(0.,x-995.);
}

float boxCoverage(vec2 p, vec2 halfSize, float aa) {
  vec2 d = abs(p)-halfSize;
  vec2 coverage = clamp(.5-d/aa,0.,1.)*min(vec2(1.),2.*halfSize/aa);
  return coverage.x*coverage.y;
}

vec3 lane(float x, float y, float direction, float speed, float spacing, float aa) {
  // The surveyed 490 m centre span projects to about 86 px. Inverse
  // perspective gives a station in metres shared by all vehicles in a lane.
  float scale = 1.-x/1660.;
  float station = 2.12*x/scale;
  float group = (station-direction*time*speed)/spacing;
  float id = floor(group)+spacing*17.;
  vec3 seed = fract(vec3(id)*vec3(.1031,.11369,.13787));
  seed += dot(seed,seed.yzx+19.19);
  seed = fract((seed.xxy+seed.yzz)*seed.zyx);
  float dx = (fract(group)-.12-.76*seed.x)*spacing*scale*scale/2.12;
  if (abs(dx)>10.) return vec3(0.);
  float truck = step(.84,seed.y)*step(speed,26.);
  float px = 1.28*scale;
  // Only the upper body clears the parapet. The far lane rides slightly higher.
  float base = y + (direction<0. ? .15 : .55)*px;
  float height = mix(.94,2.95,truck)*px;
  float halfLength = (.88+mix(2.2,6.8,truck)*scale*.38)*px;
  float body = boxCoverage(vec2(dx,base+.5*height),vec2(halfLength,height*.5),aa);
  float window = boxCoverage(vec2(dx-direction*.5*halfLength,base+.72*height),
                             vec2(.37*halfLength,.21*height),aa);
  float paint = mix(-.31,-.05,seed.z)+.09*truck;
  vec3 color = vec3(paint*body-.11*window)*(.24+.76*daylight);

  // The lens blends the lamp pair into a single point on the far approach.
  vec2 lamp = vec2(dx+.78*halfLength,base+.42*px);
  float sigma = max(aa*.51,.51*px);
  vec2 a = lamp/vec2(sigma+.12,sigma);
  float separation = .68*px/sigma;
  vec2 dxPair = a.x+vec2(-separation,separation);
  float pair = exp(-a.y*a.y)*dot(exp(-dxPair*dxPair),vec2(1.));
  float bloom = exp(-dot(a,a)*.13)*.11;
  vec3 light = direction>0. ? vec3(.68,.065,.016) : vec3(1.,.88,.66);
  float flux = (.5+.5*seed.z)*min(1.,px*px/(aa*aa));
  return color + light*(.71*pair+bloom)*flux*(1.-daylight*.95);
}

void main(){
  vec2 p = uv*size;
  if (p.y>=240.) {
    pixel = vec4(sea(p),1.);
    return;
  }
  vec3 c = texture(plate,uv).rgb;
  vec2 layer = texture(detail,uv).rg;
  // Integrate light above the bridge; retain the photographic high frequencies.
  vec2 skyUV = vec2(uv.x,uv.y/.6);
  vec3 volume = texture(atmosphere,skyUV).rgb;
  float edge = 1.-smoothstep(.53,1.,skyUV.y);
  float opacity = volume.r;
  float light = volume.g/max(.015,opacity);
  float backlight = volume.b;
  float toward = max(0.,dot(normalize(vec3((uv.x-.466)*.369,(.6-uv.y)*.103,1.)),sun));
  float forward = pow(toward,80.);
  vec3 ambient = mix(vec3(.065,.08,.115),vec3(.39,.455,.54),daylight);
  vec3 warm = mix(vec3(1.,.61,.34),vec3(1.,.98,.93),smoothstep(.015,.28,sun.y));
  vec3 cloudColor = ambient+light*(.07+.50*daylight)*warm;
  cloudColor += forward*warm*(.22*backlight+.07)*daylight;
  float alpha = (1.-layer.g)*(1.-mist)*(1.-.86*stratus)*edge*smoothstep(0.,.44,cover);
  // Project wind into image space. Near the horizon a given cloud is more
  // distant and its apparent speed drops. Keep both samples inside the sky.
  vec2 shift = drift*(1.-.86*skyUV.y);
  vec2 cycle = fract(vec2(time/105.+.5,time/105.))-.5;
  vec2 a = p-shift*cycle.x;
  vec2 b = p-shift*cycle.y;
  a.y = min(238.,a.y);
  b.y = min(238.,b.y);
  float clouds = mix(texture(detail,a/size).r,texture(detail,b/size).r,
                     smoothstep(0.,.5,abs(cycle.x)));
  float grain = cloud*(1.-layer.g)*(1.-.36*skyUV.y*skyUV.y);
  c += (clouds-layer.r)*grain;
  float relief = clamp(opacity+.42*(.5-clouds)*opacity,0.,1.);
  c += alpha*relief*(cloudColor-c)*.72;
  c += (clouds-.5)*grain*opacity*.45;
  // The disc follows the ephemeris between worker updates. Cloud opacity
  // dims the aureole and the sea glints together.
  if(disc.z>.001) {
    vec2 delta = p-disc.xy;
    float r2 = dot(delta,delta);
    float elevation = clamp((240.-disc.y)/190.,0.,1.);
    float above = 1.-smoothstep(222.,258.,disc.y);
    // The projected solar radius is ~18 px. Differential refraction
    // flattens the lower limb close to the horizon.
    float radius = length(delta*vec2(1.,1.+.14*(1.-elevation)));
    float limb = 1.-smoothstep(17.,19.,radius);
    float face = dot(phase,vec3(delta,sqrt(max(0.,324.-r2))));
    float lit = max(disc.w,smoothstep(-.7,.7,face));
    float transmission = 1.-.97*opacity;
    float intensity = disc.z*transmission;
    // Keep headroom for the bright disc. A small lens bloom can cross a
    // silhouette, while direct light is fully blocked by the bridge.
    float halo = mix(.08,.43,disc.w)/(1.+r2/1850.)+.075/(1.+r2/24000.);
    float openSky = 1.-layer.g;
    vec3 glow = tint*halo*intensity*above;
    c += glow*((1.-.77*c)*openSky+.055);
    vec3 core = mix(vec3(1.,.84,.49),vec3(1.,1.,.96),sqrt(elevation));
    core += vec3(.02,.07,.07)*(1.-smoothstep(8.,18.,radius));
    core = mix(vec3(.76,.87,1.),core,disc.w);
    c = mix(c,max(c,core),limb*lit*openSky*clamp(intensity*1.24,0.,1.));
  }
  float y = p.y-roadHeight(p.x);
  float aa = max(.72,fwidth(p.x));
  if (abs(y)<8. && p.x<1120.) {
    vec3 cars = lane(p.x,y,1.,24.5,222.,aa)+lane(p.x,y,-1.,25.7,251.,aa)
              + lane(p.x,y,1.,29.,673.,aa)+lane(p.x,y,-1.,28.4,761.,aa);
    float aerial = pow(visibility,.46+p.x*.001);
    c += cars*aerial*(1.-layer.g)*(1.-smoothstep(850.,1120.,p.x));
  }
  pixel = vec4(c,1.);
}`

export function motion(view, pause = view.parentElement.querySelector('.pause-sound')) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  if (reduced.matches || navigator.connection?.saveData) return
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2',{alpha:false,depth:false,antialias:false,powerPreference:'low-power'})
  if (!gl) return
  function programFor(source, vs=vertex) {
    const program = gl.createProgram()
    for (const [type, code] of [[gl.VERTEX_SHADER,vs],[gl.FRAGMENT_SHADER,source]]) {
      const shader = gl.createShader(type)
      gl.shaderSource(shader,code)
      gl.compileShader(shader)
      gl.attachShader(program,shader)
      gl.deleteShader(shader)
    }
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program,gl.LINK_STATUS)) {
      console.warn(gl.getProgramInfoLog(program))
      return null
    }
    gl.useProgram(program)
    const uniforms = {}
    for (let i=0;i<gl.getProgramParameter(program,gl.ACTIVE_UNIFORMS);i++) {
      const name = gl.getActiveUniform(program,i).name.replace('[0]','')
      uniforms[name] = gl.getUniformLocation(program,name)
    }
    gl.uniform1f(uniforms.crop,1)
    return {program,uniforms}
  }
  const scene = programFor(fragment,surface), sea = programFor(ocean), sky = programFor(clouds)
  if (!scene || !sea || !sky) return

  function texture(unit, wrap, target=gl.TEXTURE_2D) {
    gl.activeTexture(gl.TEXTURE0+unit)
    const map = gl.createTexture()
    gl.bindTexture(target,map)
    gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,gl.LINEAR)
    gl.texParameteri(target,gl.TEXTURE_WRAP_S,wrap)
    gl.texParameteri(target,gl.TEXTURE_WRAP_T,wrap)
    return map
  }
  function target(pass, unit, width, height, wrap) {
    const map = texture(unit,wrap)
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,width,height,0,gl.RGBA,gl.UNSIGNED_BYTE,null)
    pass.buffer = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER,pass.buffer)
    gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,map,0)
    pass.width = width
    pass.height = height
  }
  const mobile = view.clientWidth<760
  texture(0,gl.MIRRORED_REPEAT)
  texture(1,gl.MIRRORED_REPEAT)
  target(sea,2,128,128,gl.REPEAT)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR)
  const heights = texture(5,gl.REPEAT)
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RG8,128,128,0,gl.RG,gl.UNSIGNED_BYTE,null)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR)
  gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT1,gl.TEXTURE_2D,heights,0)
  gl.drawBuffers([gl.COLOR_ATTACHMENT0,gl.COLOR_ATTACHMENT1])
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE) return
  target(sky,3,mobile ? 320 : 512,mobile ? 64 : 96,gl.CLAMP_TO_EDGE)
  texture(4,gl.REPEAT,gl.TEXTURE_3D)
  gl.uniform1i(sky.uniforms.noiseMap,4)
  gl.useProgram(sea.program)
  gl.uniform4fv(sea.uniforms.modes,spectrum())
  gl.useProgram(scene.program)
  for(const [unit,name] of ['plate','detail','slopes','atmosphere'].entries())
    gl.uniform1i(scene.uniforms[name],unit)

  const columns = mobile ? 113 : 225
  const rows = mobile ? 144 : 224
  const indexCount = grid(gl,columns,rows)
  gl.uniform1i(scene.uniforms.elevation,5)
  gl.uniform1i(scene.uniforms.columns,columns)
  gl.uniform1i(scene.uniforms.rows,rows)
  let cloudTime = -1, ephemeris, epoch
  const lower = new Float32Array(2), upper = new Float32Array(2)
  let fullWidth, fullHeight, quality = 1, interval = 1000/30
  let clipTop = 0, clipBottom = 0
  function resize() {
    scene.width = Math.round(fullWidth*quality)
    scene.height = Math.round(fullHeight*quality)
    if (canvas.width!==scene.width || canvas.height!==scene.height) {
      canvas.width = scene.width
      canvas.height = scene.height
    }

    // Only the homepage crops vertically. Keep the original viewport and
    // sampling grid, including a guard band for CSS rounding and filtering.
    const align = Number(getComputedStyle(view).getPropertyValue('--sound-align'))
    const hidden = align && view.clientWidth ? Math.max(0,scene.height-view.clientHeight*scene.width/view.clientWidth) : 0
    clipTop = Math.max(0,Math.floor(hidden*align)-4)
    clipBottom = Math.max(0,Math.floor(hidden*(1-align))-4)
    gl.scissor(0,clipBottom,scene.width,scene.height-clipTop-clipBottom)

    // Each water strip advances .4*1.12/rows in screen space. Even at
    // maximum wind the vertex displacement is below .025 of the frame.
    const end = 1-clipBottom/scene.height+.025
    const strips = Math.ceil((end-.6)*rows/(.4*1.12))
    scene.count = Math.min(indexCount,(1+strips)*(columns*2+1))
  }
  function draw(pass) {
    gl.useProgram(pass.program)
    gl.bindFramebuffer(gl.FRAMEBUFFER,pass.buffer || null)
    gl.viewport(0,0,pass.width,pass.height)
    gl.uniform1f(pass.uniforms.time,seconds)
    if (pass.count) gl.drawElements(gl.TRIANGLE_STRIP,pass.count,gl.UNSIGNED_SHORT,0)
    else gl.drawArrays(gl.TRIANGLES,0,3)
  }
  function render() {
    if (seconds-cloudTime>.25) {
      gl.useProgram(sky.program)
      gl.uniform2fv(sky.uniforms.lower,lower)
      gl.uniform2fv(sky.uniforms.upper,upper)
      draw(sky)
      cloudTime = seconds
    }
    draw(sea)
    gl.activeTexture(gl.TEXTURE5)
    gl.generateMipmap(gl.TEXTURE_2D)
    gl.activeTexture(gl.TEXTURE2)
    gl.generateMipmap(gl.TEXTURE_2D)
    gl.useProgram(scene.program)
    const {disc,velocity} = ephemeris
    const dt = Math.min(60,seconds-epoch)
    gl.uniform4f(scene.uniforms.disc,disc[0]+dt*velocity[0],disc[1]+dt*velocity[1],disc[2],disc[3])
    if (clipTop || clipBottom) gl.enable(gl.SCISSOR_TEST)
    draw(scene)
    if (clipTop || clipBottom) gl.disable(gl.SCISSOR_TEST)
  }
  let ready = false, visible = false, frame, last = 0, seconds = 0, next = 0
  let paused = false
  if (pause) pause.onclick = () => {
    paused = !paused
    const action = paused ? 'Play' : 'Pause'
    if (pause.hasAttribute('aria-label')) {
      pause.setAttribute('aria-label', action + ' animation')
      pause.classList.toggle('paused', paused)
    } else pause.textContent = action
    resume()
  }
  // Degrade only after two seconds of sustained missed frames. Ignore long
  // stalls from tab switches. A new page load starts at full quality.
  let measured = 0, frames = 0
  function loop(now) {
    frame = requestAnimationFrame(loop)
    if (now+.8 < next) return
    next = Math.max(now+interval*.5,next+interval)
    if (last && now-last<250 && interval<50) {
      measured += now-last
      frames++
      if (measured>=2000) {
        if (measured/frames>interval*1.28) {
          if (quality===1) { quality = .75; resize() }
          else interval = 50
        }
        measured = frames = 0
      }
    }
    const dt = last ? Math.min(.1,(now-last)/1000) : 0
    seconds += dt
    for (let k=0;k<2;k++) {
      lower[k] += dt*ephemeris.lower[k]
      upper[k] += dt*ephemeris.upper[k]
    }
    last = now
    render()
  }
  function resume() {
    cancelAnimationFrame(frame)
    last = next = 0
    canvas.hidden = !ready
    if (pause) pause.hidden = canvas.hidden || reduced.matches
    if (!canvas.hidden && visible && !document.hidden && !paused && !reduced.matches) frame = requestAnimationFrame(loop)
  }
  canvas.addEventListener('webglcontextlost',() => { ready = false; resume() })
  reduced.addEventListener('change',resume)
  document.addEventListener('visibilitychange',resume)
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; resume() }).observe(view)
  // A narrower window can reveal previously clipped pixels before the
  // worker finishes resizing the background, even while motion is paused.
  if (view.classList.contains('sound-view')) new ResizeObserver(() => {
    if (!ready) return
    const top = clipTop, bottom = clipBottom
    resize()
    if (clipTop < top || clipBottom < bottom) render()
  }).observe(view)
  canvas.hidden = true
  view.append(canvas)

  return (image, params) => {
    if (gl.isContextLost()) return
    const {width,height} = image
    if (params.noise) {
      gl.activeTexture(gl.TEXTURE4)
      gl.texImage3D(gl.TEXTURE_3D,0,gl.R8,64,64,64,0,gl.RED,gl.UNSIGNED_BYTE,params.noise)
    }
    if (params.detail) {
      gl.activeTexture(gl.TEXTURE1)
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RG8,width,height,0,gl.RG,gl.UNSIGNED_BYTE,params.detail)
    }
    gl.activeTexture(gl.TEXTURE0)
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image)
    const crop = Math.min(1,view.clientWidth/(view.clientHeight*3.6))
    fullHeight = Math.min(height,view.clientWidth<760 ? 384 : 540)
    fullWidth = Math.round(crop*fullHeight*3.6)
    resize()
    ephemeris = {disc:params.disc,velocity:params.velocity,lower:params.lower,upper:params.upper}
    epoch = seconds
    for (const pass of [sky,scene]) {
      gl.useProgram(pass.program)
      const u = pass.uniforms
      gl.uniform1f(u.cover,params.cover)
      gl.uniform3fv(u.sun,params.sun)
    }
    const u = scene.uniforms
    gl.uniform1f(u.crop,crop)
    gl.uniform1f(u.wind,params.wind)
    gl.uniform2fv(u.flow,params.flow)
    gl.uniform2f(u.drift,params.lower[0]*22000,-params.lower[1]*1400)
    for (const key of ['daylight','cloud','visibility','mist','stratus']) gl.uniform1f(u[key],params[key])
    gl.uniform3fv(u.phase,params.phase)
    gl.uniform3fv(u.tint,params.tint)
    ready = true
    cloudTime = -1
    render()
    resume()
  }
}
