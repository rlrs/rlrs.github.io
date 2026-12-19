// Run from the repository root with Node and sharp. See README for the three inputs.
const sharp = require('sharp')
const width = 2160, height = 600, horizon = 360
const clamp = x => Math.max(0, Math.min(255, Math.round(x)))
const raw = {width, height, channels: 1}

async function bake(photo, sky, sea) {
  // Register the sea line at y=454 in a 1440-wide reference frame.
  const source = await sharp(photo).resize(width).greyscale().raw().toBuffer()
  const clouds = await sharp(sky)
    .extract({left:2230, top:1400, width:2360, height:610})
    .resize(width,horizon,{fit:'fill'}).greyscale().raw().toBuffer()
  const waves = await sharp(sea).resize(width).greyscale().raw().toBuffer()
  const background = await sharp(clouds, {raw:{width,height:horizon,channels:1}})
    .blur(110).greyscale().raw().toBuffer()
  const texture = Buffer.alloc(width*height)
  const mask = Buffer.alloc(width*252)
  for (let i=0; i<texture.length; ++i) {
    const x=i%width, y=Math.floor(i/width)
    if (y<horizon) {
      // Retain cloud structure while removing the baked-in solar gradient.
      const k=i
      texture[i]=clamp(128+3.4*(clouds[k]-background[k])+.42*(background[k]-110))
      if (y<108) continue
      // Local black/white levels on the hazy far approach differ from the near piers.
      const u=x/1.5, v=y/1.5+214
      const far=Math.max(0,Math.min(1,(u-600)/650))
      const white=91+Math.min(14,u*.024)-Math.max(0,v-380)*(.07+.22*far)
      const black=Math.max(0,(u-300)*.051)
      const value=source[i+321*width]
      const opacity=(white-4-value)/(white-4-black)
      mask[i-108*width]=clamp(255*opacity)
    } else {
      // Compress distant wave rows toward the horizon and break up the
      // reflection of each pier using the photographed surface slopes.
      const z = (y-horizon)/240
      const row = 1070+Math.floor(345*Math.sqrt(z))
      const wave = waves[row*width+x] - (140-43*Math.sqrt(z))
      const jitter = Math.sin(y*731)*3 + wave*.3
      const reflected = Math.round(x+jitter*(.5+z*4))
      const pier = mask[(239-Math.floor(z*100))*width+reflected]/255
      texture[i]=clamp(128+wave*1.6-pier*66*Math.exp(-z*8))
    }
  }
  await sharp(Buffer.concat([texture,mask]), {raw:{...raw,height:height+252}})
    .webp({quality:81,effort:6}).toFile('static/img/sound.webp')
}
bake(...process.argv.slice(2))
