// Small periodic volumes and height fields stay on the GPU. The two passes
// run independently so the slower cloud layer can be reused between frames.
export const ocean = `#version 300 es
precision highp float;
in vec2 uv;
layout(location=0) out vec4 field;
layout(location=1) out vec2 elevation;
uniform vec4 modes[64]; // integer wave vector, angular frequency, phase
uniform float time;

void main() {
  vec2 height = vec2(0.);
  vec2 slope = vec2(0.), chop = vec2(0.);
  for (int i=0; i<64; i++) {
    vec4 wave = modes[i];
    float theta = dot(vec2(uv.x,1.-uv.y),wave.xy)*6.2831853 - wave.z*time + wave.w;
    // Gravity waves share a phase between vertical displacement and slope.
    float invK = inversesqrt(dot(wave.xy,wave.xy));
    vec2 contribution = wave.xy*invK*sin(theta);
    float displacement = cos(theta)*invK;
    if(i<36) { slope += contribution; height.x += displacement; }
    else { chop += contribution; height.y += displacement; }
  }
  field = .5 + vec4(slope,chop)*.048;
  elevation = .5 + height*.28;
}`

export const clouds = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 uv;
out vec4 field;
uniform sampler3D noiseMap;
uniform vec3 sun;
uniform float time, cover;
uniform vec2 lower, upper;

// Coordinates in km. Track two wind speeds through the depth of the cloud.
float density(vec3 p) {
  float h = (p.y-.50)/.94;
  float profile = smoothstep(0.,.16,h)*(1.-smoothstep(.48,1.,h));
  // Shear the density field with height and let its fine structure evolve.
  p.xz -= mix(lower,upper,smoothstep(0.,1.,h));
  vec3 q = p*vec3(.116,.38,.085);
  float body = texture(noiseMap,q).r;
  float erosion = texture(noiseMap,q*4.1+vec3(.2,.07,time*.0006)).r;
  float n = body + .26*(erosion-.5) - .21*(1.-profile);
  return profile*smoothstep(.67-.38*cover,.86-.38*cover,n);
}

void main() {
  vec3 ray = vec3((uv.x-.466)*.369, .06154*uv.y, 1.);
  // At grazing angles distant cloud detail disappears into haze.
  float start = 7.6;
  float stepKm = .98;
  float trans = 1., scattered = 0., depth = 0.;
  for(int i=0;i<18;i++) {
    vec3 p = ray*(start+(float(i)+.5)*stepKm);
    if(p.y<.5 || p.y>1.44) continue;
    float d = density(p);
    if (d<.002) continue;
    float shadow = density(p+sun*.28)*.52+density(p+sun*.85)*.83;
    float direct = exp(-3.*shadow);
    float absorb = 1.-exp(-d*stepKm*1.35);
    float ambient = smoothstep(.5,1.35,p.y);
    scattered += trans*absorb*(.22+.33*ambient+.45*direct);
    depth += trans*absorb*direct;
    trans *= 1.-absorb;
    if(trans<.018) break;
  }
  field = vec4(vec3(1.-trans, scattered, depth)*smoothstep(.018,.035,ray.y),1.);
}`

// Stratify by wavelength, then sample direction and phase independently.
// Avoid duplicated harmonics and locked phases that reinforce parallel bands.
export function spectrum() {
  const values = new Float32Array(64*4)
  let seed = 42316
  function random() {
    seed = (Math.imul(seed,1664525)+1013904223)>>>0
    return seed/4294967296
  }
  for(const [first,count,period,spread] of [[0,36,46,1.08],[36,28,10,1.43]]) {
    const used = new Set()
    for(let i=0;i<count;i++) {
      const radius = 3+32*((i+random())/count)**1.35
      let x,y
      do {
        const angle = (2*random()-1)*spread
        x = Math.round(radius*Math.sin(angle))
        y = Math.round(radius*Math.cos(angle))
      } while (used.has(x+128*y))
      used.add(x+128*y)
      const k = 2*Math.PI*Math.hypot(x,y)/period
      values.set([x,y,Math.sqrt(9.81*k),random()*2*Math.PI],(first+i)*4)
    }
  }
  return values
}
