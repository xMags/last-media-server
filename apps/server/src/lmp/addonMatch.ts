import path from 'node:path'
import type { Db } from '../db/client.js'
import { mainArtist } from '../library/music.js'
import { type TrackRow, searchTracks, tracksByArtistNames } from '../music/catalog.js'

/**
 * Finds the library's songs that may be the one Last Music Player asks for.
 * The Player makes the final choice with strict rules of its own, so this only
 * has to offer the likely ones, best first, and nothing when none is close.
 */

export interface WantedSong {
  title: string
  artists: string[]
  album?: string
  durationMs?: number
}

const MAX_CANDIDATES = 10
const SEARCH_LIMIT = 200
const MAX_ARTIST_NAMES = 20

/** The share of words two titles must have in common, from 0 to 1. */
const MIN_TITLE_LIKENESS = 0.6
const LENGTH_TOLERANCE_MS = 10_000
const LENGTH_WEIGHT = 0.25
const ALBUM_WEIGHT = 0.05

/** What Windows plays. The library may also hold AIFF, APE and WavPack files, which it doesn't. */
const PLAYER_EXTENSIONS = new Set([
  '.mp3', '.m4a', '.aac', '.flac', '.wav', '.wma', '.ogg', '.opus',
])

const BRACKETED = /[([][^)\]]*[)\]]/g
const GUEST_CREDIT = /\s(?:feat|ft|featuring)\b.*$/i
const TITLE_PART_BREAK = /\s[-\u2013\u2014|]\s/
const ARTIST_BREAK = /[,;&]|\s(?:feat|ft|featuring|and|x)\b\.?/i

export function findCandidates(db: Db, libIds: number[], wanted: WantedSong): TrackRow[] {
  const artistNames = namesIn(wanted.artists)

  return possibleSongs(db, libIds, wanted.title, artistNames)
    .filter((song) => playsInPlayer(song) && isByAny(artistNames, song))
    .map((song) => ({ song, title: compareTitles(wanted.title, song.title) }))
    .filter(({ title }) => title.closest >= MIN_TITLE_LIKENESS)
    .map(({ song, title }) => ({ song, score: title.score + detailScore(wanted, song) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES)
    .map(({ song }) => song)
}

export function playsInPlayer(song: Pick<TrackRow, 'path'>): boolean {
  return PLAYER_EXTENSIONS.has(path.extname(song.path).toLowerCase())
}

/** Everyone the song credits, guests included. */
export function fullCredit(song: Pick<TrackRow, 'artistCredit' | 'artistName'>): string {
  return song.artistCredit ?? song.artistName
}

/**
 * Two lookups, because each finds what the other misses: the artist's songs
 * whatever the accents in their titles, and title matches whose artist is
 * written differently or only a guest.
 */
function possibleSongs(db: Db, libIds: number[], title: string, artistNames: string[]): TrackRow[] {
  const byArtist = tracksByArtistNames(db, libIds, artistNames)
  const byTitle = searchTracks(db, libIds, searchWords(title), SEARCH_LIMIT)
  return [...new Map([...byArtist, ...byTitle].map((song) => [song.id, song])).values()]
}

/**
 * The title as the music search takes it. That search tells "é" from "e", so an
 * accented word is searched by its plain parts: "Café" by "Caf".
 */
function searchWords(title: string): string {
  const words = withoutNotes(title).normalize('NFC').match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  const plainParts = words.flatMap((word) => word.match(/[a-z0-9]+/gi) ?? [word])
  return plainParts.join(' ') || title
}

/** Every artist name in the credits: "A, B & C" may arrive as one text. */
function namesIn(credits: string[]): string[] {
  const names = credits.flatMap((credit) => [
    credit,
    mainArtist(credit),
    ...credit.split(ARTIST_BREAK),
  ])
  const usable = names.map((name) => name.trim()).filter((name) => comparable(name) !== '')
  return [...new Set(usable)].slice(0, MAX_ARTIST_NAMES)
}

/** Files often carry the artist in the title ("Artist - Song"), so that counts too. */
function isByAny(artistNames: string[], song: TrackRow): boolean {
  if (artistNames.length === 0) return true

  const places = [fullCredit(song), song.title].map(comparable)
  return artistNames
    .map(comparable)
    .some((name) => places.some((place) => holdsName(place, name)))
}

function holdsName(text: string, name: string): boolean {
  if (` ${text} `.includes(` ${name} `)) return true
  return withoutSpaces(text) === withoutSpaces(name)
}

/**
 * `closest` compares the titles' most alike forms, so "Song (Remastered)" is as
 * close to "Song" as can be; `score` also weighs the full titles, so that the
 * version that was asked for comes first.
 */
function compareTitles(wanted: string, offered: string): { closest: number; score: number } {
  const offeredForms = titleForms(offered)
  const likenesses = titleForms(wanted).flatMap((wantedForm) =>
    offeredForms.map((offeredForm) => sharedWords(wantedForm, offeredForm)),
  )
  const closest = Math.max(...likenesses)
  const full = sharedWords(comparableTitle(wanted), comparableTitle(offered))
  return { closest, score: (closest + full) / 2 }
}

function detailScore(wanted: WantedSong, song: TrackRow): number {
  const isSameAlbum = !!wanted.album && comparable(wanted.album) === comparable(song.albumName)
  return lengthScore(wanted.durationMs, song.durationMs) + (isSameAlbum ? ALBUM_WEIGHT : 0)
}

function lengthScore(wantedMs: number | undefined, songMs: number | null): number {
  if (!wantedMs || !songMs) return 0
  return Math.abs(wantedMs - songMs) <= LENGTH_TOLERANCE_MS ? LENGTH_WEIGHT : -LENGTH_WEIGHT
}

/**
 * The title without its notes, and each part of "Film - Song". The notes count
 * only when there is nothing else, or two songs from one concert would seem
 * alike for sharing "(Live at the Harbour)".
 */
function titleForms(title: string): string[] {
  const bare = withoutNotes(title)
  const forms = [bare, ...bare.split(TITLE_PART_BREAK)].map(comparable).filter((form) => form !== '')
  return forms.length > 0 ? forms : [comparableTitle(title)]
}

/** Without bracketed notes and guest credits: "Song (Live) feat. B" becomes "Song". */
function withoutNotes(title: string): string {
  return title.replace(BRACKETED, ' ').replace(GUEST_CREDIT, '').trim()
}

/** Dice's measure: 1 when both have the same words, 0 when they share none. */
function sharedWords(a: string, b: string): number {
  const wordsOfA = new Set(a.split(' '))
  const wordsOfB = new Set(b.split(' '))
  const shared = [...wordsOfA].filter((word) => wordsOfB.has(word)).length
  return (2 * shared) / (wordsOfA.size + wordsOfB.size)
}

/** A title of symbols only ("???") has no comparable form and stands for itself. */
function comparableTitle(title: string): string {
  return comparable(title) || title.trim().toLowerCase()
}

/** Lower case words without accents or punctuation, one space apart. */
function comparable(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f'’`]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
}

function withoutSpaces(text: string): string {
  return text.replaceAll(' ', '')
}
