export const fallback = {cloud_cover:50, visibility:28000, precipitation:0, wind_speed_10m:14, wind_direction_10m:235}
const key = 'oresund-weather-v4'
export const ttl = 15*60000
let cached
try { cached = JSON.parse(localStorage.getItem(key)) } catch {}

function valid(data) {
  return Object.keys(fallback).every(k => Number.isFinite(data?.[k]) && data[k]>=0)
    && data.cloud_cover<=100
}

export async function conditions() {
  const now = Date.now()
  if (valid(cached?.data) && Math.abs(now-cached.time)<ttl) return cached
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(),4000)
  try {
    const fields = [...Object.keys(fallback),'relative_humidity_2m','cloud_cover_low',
      'wind_speed_925hPa','wind_direction_925hPa','wind_speed_850hPa','wind_direction_850hPa'].join(',')
    const response = await fetch('https://api.open-meteo.com/v1/forecast?latitude=55.57&longitude=12.89&current='+fields,
      {signal:controller.signal, referrerPolicy:'no-referrer'})
    if (!response.ok) return
    const {current} = await response.json()
    if (valid(current)) {
      cached = {time:now,data:current}
      try { localStorage.setItem(key,JSON.stringify(cached)) } catch {}
      return cached
    }
  } catch {
    // The ephemeris still works offline.
  } finally { clearTimeout(timeout) }
}
