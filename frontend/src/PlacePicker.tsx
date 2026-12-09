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
  const canSearch = !place && query.length >= 2
  const search = open && canSearch
  const matchingResult = canSearch && result?.query === query ? result : undefined
  const hits = open ? matchingResult : undefined
  const activePlace = hits?.places[active]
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

  function close() {
    setOpen(false)
    setActive(-1)
  }

  function choose(item: Place) {
    onChange(item.label, item)
    close()
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      close()
      return
    }
    if (canSearch && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      setOpen(true)
      const count = matchingResult?.places.length ?? 0
      const forward = event.key === 'ArrowDown'
      if (count) setActive(index => {
        if (index < 0 || index >= count) return forward ? 0 : count - 1
        return (index + count + (forward ? 1 : -1)) % count
      })
      return
    }
    const selection = activePlace ?? (hits?.places.length === 1 ? hits.places[0] : undefined)
    if (event.key === 'Enter' && selection) {
      event.preventDefault()
      choose(selection)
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
          placeholder="U.S. city or ZIP"
          maxLength={120}
          autoComplete="off"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={hasOptions}
          aria-controls={hasOptions ? `${id}-results` : undefined}
          aria-activedescendant={activePlace ? `${id}-${active}` : undefined}
          required
          onChange={event => {
            setOpen(true)
            setActive(-1)
            onChange(event.target.value, null)
          }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={close}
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
                'No matches. Try a U.S. city or ZIP code.'}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
