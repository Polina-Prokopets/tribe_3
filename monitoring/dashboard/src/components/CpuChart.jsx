import { useEffect, useRef, useState } from 'react'

export default function CpuChart({ series, height = 280 }) {
  const wrapRef = useRef(null)
  const [width, setWidth] = useState(0)

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      setWidth(entries[0].contentRect.width)
    })
    ro.observe(el)
    setWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])

  const margin = { top: 16, right: 12, bottom: 30, left: 44 }
  const W = Math.max(width, 10)
  const H = height
  const plotW = W - margin.left - margin.right
  const plotH = H - margin.top - margin.bottom

  const maxPts = Math.max(...series.map((s) => s.points.length), 1)
  const xFor = (i) => margin.left + (maxPts > 1 ? (i / (maxPts - 1)) * plotW : 0)
  const yFor = (v) => margin.top + (1 - v / 100) * plotH

  const linePath = (points) =>
    points.map((p, i) => `${i === 0 ? 'M' : 'L'}${xFor(i).toFixed(1)},${yFor(p.v).toFixed(1)}`).join(' ')

  const areaPath = (points) => {
    if (!points.length) return ''
    const base = margin.top + plotH
    return `${linePath(points)} L${xFor(points.length - 1).toFixed(1)},${base} L${xFor(0).toFixed(1)},${base} Z`
  }

  const yTicks = [0, 25, 50, 75, 100]

  const xTicks = []
  if (maxPts > 1) {
    const count = Math.min(5, maxPts)
    for (let k = 0; k < count; k++) {
      xTicks.push(Math.round((k / (count - 1)) * (maxPts - 1)))
    }
  }

  const fmtTime = (t) => {
    const d = new Date(t)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }

  return (
    <div className="chart">
      <div className="chart-legend">
        {series.map((s) => (
          <span key={s.name} className="legend-item">
            <span className="legend-dot" style={{ background: s.color }} />
            {s.name}
          </span>
        ))}
      </div>

      <div ref={wrapRef} style={{ width: '100%' }}>
        <svg width={W} height={H} role="img" aria-label="График загрузки CPU в процентах">
          {yTicks.map((t) => (
            <g key={t}>
              <line
                x1={margin.left}
                y1={yFor(t)}
                x2={W - margin.right}
                y2={yFor(t)}
                stroke="var(--border)"
              />
              <text x={margin.left - 8} y={yFor(t) + 4} textAnchor="end" className="axis-label">
                {t}%
              </text>
            </g>
          ))}

          {xTicks.map((i) => {
            const p = series[0]?.points[i]
            if (!p) return null
            return (
              <text key={i} x={xFor(i)} y={H - 8} textAnchor="middle" className="axis-label">
                {fmtTime(p.t)}
              </text>
            )
          })}

          {series.map((s) => {
            const gradId = `grad-${s.name.replace(/\W/g, '')}`
            const last = s.points[s.points.length - 1]
            return (
              <g key={s.name}>
                <defs>
                  <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={s.color} stopOpacity="0.28" />
                    <stop offset="100%" stopColor={s.color} stopOpacity="0" />
                  </linearGradient>
                </defs>
                <path d={areaPath(s.points)} fill={`url(#${gradId})`} />
                <path
                  d={linePath(s.points)}
                  fill="none"
                  stroke={s.color}
                  strokeWidth="2"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                {last && (
                  <>
                    <circle cx={xFor(s.points.length - 1)} cy={yFor(last.v)} r="4" fill={s.color} />
                    <circle
                      cx={xFor(s.points.length - 1)}
                      cy={yFor(last.v)}
                      r="4"
                      fill={s.color}
                      className="halo"
                    />
                  </>
                )}
              </g>
            )
          })}
        </svg>
      </div>
    </div>
  )
}
