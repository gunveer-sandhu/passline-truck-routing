import { useEffect, useId, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { CircleDot, MapPin, Search } from 'lucide-react'
import { request } from './planner'
import type { Place } from './types'

type Props = {
  label: 'Origin' | 'Destination'
  place: Place | null
  value: string
  onChange: (value: string, place: Place | null) => void
}

export default function PlacePicker({ label, place, value, onChange }: Props) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const [result, setResult] = useState<{ query: string; places: Place[]; error?: true }>()
  const query = value.trim()
  const search = open && !place && query.length >= 2
  const hits = search && result?.query === query ? result : undefined
  const Icon = label === 'Origin' ? CircleDot : MapPin

  useEffect(() => {
    if (!search) return
    const controller = new AbortController()
    const timeout = window.setTimeout(async () => {
      try {
        const { places } = await request<{ places: Place[] }>(`/api/places?q=${encodeURIComponent(query)}`, { signal: controller.signal })
        if (!controller.signal.aborted) setResult({ query, places })
      } catch {
        if (!controller.signal.aborted) setResult({ query, places: [], error: true })
      }
    }, 250)
    return () => {
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [query, search])

  function choose(item: Place) {
    onChange(item.label, item)
    setOpen(false)
    setActive(-1)
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    const count = hits?.places.length ?? 0
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      setOpen(false)
      return
    }
    if (!count || !hits) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setActive(index => event.key === 'ArrowDown' ? (index + 1) % count : index <= 0 ? count - 1 : index - 1)
    }
    if (event.key === 'Enter' && (active >= 0 || count === 1)) {
      event.preventDefault()
      choose(hits.places[Math.max(0, active)])
    }
  }

  const hasOptions = Boolean(hits?.places.length)
  return (
    <div className="place-field">
      <label htmlFor={id}>{label}</label>
      <div className="input-wrap">
        <Icon size={17} aria-hidden="true" />
        <input
          id={id}
          value={value}
          placeholder="City or ZIP"
          autoComplete="off"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={hasOptions}
          aria-controls={hasOptions ? `${id}-results` : undefined}
          aria-activedescendant={hasOptions && active >= 0 ? `${id}-${active}` : undefined}
          required
          onChange={event => {
            setOpen(true)
            setActive(-1)
            onChange(event.target.value, null)
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
        />
      </div>
      {search && (
        <div className="place-results">
          {hasOptions ? (
            <ul id={`${id}-results`} role="listbox" aria-label={`${label} matches`}>
              {hits?.places.map((item, index) => (
                <li
                  key={item.id ?? `${item.lat},${item.lon}`}
                  id={`${id}-${index}`}
                  role="option"
                  aria-selected={active === index}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => choose(item)}
                >
                  <MapPin size={15} aria-hidden="true" />
                  <span>{item.label}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p role="status">
              <Search size={15} aria-hidden="true" />
              {!hits ? 'Finding places…' : hits.error ? 'Place search unavailable. Edit the query to retry.' :
                'No matches. Try a city or ZIP code.'}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
