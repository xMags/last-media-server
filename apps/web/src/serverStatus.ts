import { createContext, useContext } from 'react'

/** Live server state from the shell's poll, shown on the Settings page. */
export interface ServerStatus { online: boolean; version: string | null }

export const ServerStatusContext = createContext<ServerStatus>({ online: true, version: null })

export const useServerStatus = () => useContext(ServerStatusContext)