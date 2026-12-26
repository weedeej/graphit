export const minute = 60_000
const suffix = { minute: 'm', hour: 'h', day: 'd', week: 'w', month: 'mo', year: 'y' }
const spoken = new Intl.RelativeTimeFormat('en')

// Count local days even when a daylight saving change adds or removes an hour.
export function interactionDays(then: Date, now: Date) {
  const minutes = (now.getTime() - then.getTime()) / minute
  return Math.floor((minutes + then.getTimezoneOffset() - now.getTimezoneOffset()) / (24 * 60))
}

export function interactionTime(timestamp: number | undefined, now: Date) {
  if (typeof timestamp !== 'number') return
  const then = new Date(timestamp)
  if (Number.isNaN(then.getTime())) return
  const dateTime = then.toISOString()
  const age = (count: number, unit: keyof typeof suffix) => ({
    dateTime, label: count + suffix[unit], description: spoken.format(-count, unit),
  })

  const minutes = Math.floor((now.getTime() - timestamp) / minute)
  if (minutes < 1) return { dateTime, label: 'now', description: 'now' }
  if (minutes < 60) return age(minutes, 'minute')

  const days = interactionDays(then, now)
  if (days < 1) return age(Math.floor(minutes / 60), 'hour')
  if (days < 7) return age(days, 'day')

  // An interaction on the 31st reaches a full month on a shorter month's last day.
  let months = (now.getFullYear() - then.getFullYear()) * 12 + now.getMonth() - then.getMonth()
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()
  const anniversary = new Date(then)
  anniversary.setFullYear(now.getFullYear(), now.getMonth(), Math.min(then.getDate(), lastDay))
  if (anniversary > now) months--
  if (months < 1) return age(Math.floor(days / 7), 'week')
  return months < 12 ? age(months, 'month') : age(Math.floor(months / 12), 'year')
}
