'use client'

import { useSyncExternalStore } from 'react'

type ThemeListener = () => void

const listeners = new Set<ThemeListener>()
let observer: MutationObserver | null = null
let currentIsLight = true

function readIsLight(): boolean {
  if (typeof document === 'undefined') return true
  return !document.documentElement.classList.contains('dark')
}

function notifyListeners() {
  const next = readIsLight()
  if (next !== currentIsLight) {
    currentIsLight = next
    listeners.forEach((listener) => listener())
  }
}

function subscribe(listener: ThemeListener): () => void {
  listeners.add(listener)

  if (typeof window !== 'undefined' && listeners.size === 1) {
    currentIsLight = readIsLight()
    observer = new MutationObserver(notifyListeners)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    })
    window.addEventListener('storage', notifyListeners)
  }

  return () => {
    listeners.delete(listener)
    if (typeof window !== 'undefined' && listeners.size === 0) {
      observer?.disconnect()
      observer = null
      window.removeEventListener('storage', notifyListeners)
    }
  }
}

function getSnapshot(): boolean {
  currentIsLight = readIsLight()
  return currentIsLight
}

function getServerSnapshot(): boolean {
  return true
}

/**
 * Hook to get current theme state and listen for changes.
 * Uses a single shared MutationObserver + storage listener via useSyncExternalStore.
 * Returns true if light mode, false if dark mode.
 */
export function useTheme() {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}

