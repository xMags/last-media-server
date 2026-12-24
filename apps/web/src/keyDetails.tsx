import type { KeyApp } from './api'
import { CopyButton, Field } from './ui'

/** A value to copy, in the boxed style used for keys and addresses. */
export function Secret({ value }: { value: string }) {
  return <div className="secret"><span>{value}</span><CopyButton text={value} /></div>
}

/**
 * What to do with a key that was just made: the key, and the addresses the
 * chosen app needs. Shown once, so everything to copy is here.
 */
export function KeyDetails({ keyValue, app, username, outsideUrl }: { keyValue: string; app: KeyApp; username: string; outsideUrl: string }) {
  const here = window.location.origin
  const server = (outsideUrl || here).replace(/\/+$/, '')
  const addon = (origin: string) => `${origin.replace(/\/+$/, '')}/addon/${keyValue}/manifest.json`
  return (
    <div className="form">
      <div>Copy it now. The server keeps only a fingerprint, so this is the only time it's shown.</div>
      <Secret value={keyValue} />
      {(app === 'halo' || app === 'any') && (
        <>
          <Field label="Halo add-on address" hint="Paste it into Halo's add-ons. Works on this network.">
            <Secret value={addon(here)} />
          </Field>
          {outsideUrl && (
            <Field label="From outside your home">
              <Secret value={addon(outsideUrl)} />
            </Field>
          )}
        </>
      )}
      {app === 'lmp' && (
        <>
          <Field label="Provider address" hint="In Last Music Player's Settings, choose API key, then paste this as the Provider URL and the key as the API key.">
            <Secret value={server} />
          </Field>
          <Field label="Playback addon address" hint="To play the songs you find from this server instead, add this address and the key on the Player's Addons page.">
            <Secret value={`${server}/player`} />
          </Field>
        </>
      )}
      {app === 'subsonic' && (
        <>
          <Field label="Server"><Secret value={server} /></Field>
          <Field label="Username" hint="Sign in to the app with this name and the key as the password.">
            <Secret value={username} />
          </Field>
        </>
      )}
    </div>
  )
}
