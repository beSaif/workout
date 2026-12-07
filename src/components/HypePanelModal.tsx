"use client"

import { useState } from "react"
import { UserProfile } from "@/lib/types"
import { daysSinceDate } from "@/lib/layoff"
import EscapeKey from "@/components/EscapeKey"

/** What a tapped gymbro receives, under your name. */
export const GYM_NUDGE_TEXT = "notified you to come to the gym 🏋️"

function initials(name: string) {
  return name
    .split(" ")
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("")
}

interface Props {
  friends: UserProfile[]
  /** Last confirmed session date per friend, keyed by lowercased email. */
  friendLastActive?: Record<string, string>
  /** Set when the session just confirmed raised the best e1RM. */
  pr?: { e1rm: number; previous: number } | null
  /** Short main-lift label for the PR line, e.g. "Bench". */
  liftLabel?: string
  onClose: () => void
  onShareWorkout?: () => void
}

function formatKg(kg: number): string {
  return String(Math.round(kg * 10) / 10)
}

function gapLabel(days: number | null): string {
  if (days === null) return "no sessions yet"
  if (days === 0) return "trained today"
  if (days === 1) return "1 day since last session"
  return `${days} days since last session`
}

export default function HypePanelModal({ friends, friendLastActive, pr, liftLabel, onClose, onShareWorkout }: Props) {
  const [notified, setNotified] = useState<Set<string>>(new Set())
  const [sending, setSending] = useState<string | null>(null)

  // Longest away first; a friend who has never logged a session tops the list.
  const rows = friends
    .map((f) => {
      const last = friendLastActive?.[f.email.trim().toLowerCase()]
      return { friend: f, days: last ? daysSinceDate(last) : null }
    })
    .sort((a, b) => (b.days ?? Infinity) - (a.days ?? Infinity))

  async function nudge(email: string) {
    if (sending || notified.has(email)) return
    setSending(email)
    try {
      const res = await fetch("/api/messages/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toEmail: email, text: GYM_NUDGE_TEXT }),
      })
      if (res.ok) setNotified((prev) => new Set(prev).add(email))
    } finally {
      setSending(null)
    }
  }

  return (
    <div
      role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex flex-col bg-zinc-950 animate-slide-up"
      style={{ paddingTop: "env(safe-area-inset-top)" }}
    >
      <EscapeKey onEscape={onClose} />
      {/* Top bar */}
      <div className="flex items-center justify-end gap-4 px-5 pt-5 pb-2">
        {onShareWorkout && (
          <button
            onClick={onShareWorkout}
            className="text-white hover:text-zinc-200 text-sm font-medium transition-colors active:scale-95"
          >
            share 📸
          </button>
        )}
        <button
          onClick={onClose}
          className="text-zinc-500 hover:text-zinc-300 text-sm transition-colors"
        >
          {notified.size > 0 ? "done" : "skip"}
        </button>
      </div>

      {/* Title block */}
      <div className="px-6 pt-4 pb-6 animate-fade-up">
        {pr && (
          <div className="mb-6 rounded-2xl bg-amber-400/10 border border-amber-400/30 px-4 py-3.5">
            <p className="text-amber-300 text-xs uppercase tracking-widest font-semibold">
              new {liftLabel ? `${liftLabel} ` : ""}e1RM PR 🏆
            </p>
            <p className="text-white text-3xl font-bold tracking-tight mt-1">{formatKg(pr.e1rm)} kg</p>
            <p className="text-zinc-400 text-xs mt-0.5">
              +{formatKg(pr.e1rm - pr.previous)} kg on your previous best of {formatKg(pr.previous)} kg
            </p>
          </div>
        )}
        <p className="text-zinc-500 text-xs uppercase tracking-widest font-semibold mb-1">
          session done
        </p>
        {friends.length > 0 && (
          <h2 className="text-[2rem] font-bold text-white tracking-tight leading-tight">
            who needs
            <br />
            the gym? 😤
          </h2>
        )}
      </div>

      {/* Scrollable content */}
      <div className="flex-1 overflow-y-auto px-5 pb-8">
        <div className="flex flex-col gap-2">
          {friends.length === 0 ? (
            onShareWorkout && (
              <button
                onClick={onShareWorkout}
                className="w-full py-3.5 rounded-2xl bg-white text-zinc-900 text-sm font-semibold hover:bg-zinc-100 active:scale-[0.98] transition-all"
              >
                share this session 📸
              </button>
            )
          ) : (
            rows.map(({ friend: f, days }, i) => {
              const done = notified.has(f.email)
              return (
                <button
                  key={f.email}
                  onClick={() => nudge(f.email)}
                  disabled={done || sending === f.email}
                  className="flex items-center gap-3 w-full px-4 py-3.5 rounded-2xl bg-zinc-900 hover:bg-zinc-800 active:scale-[0.98] active:bg-zinc-800 transition-all text-left animate-fade-up disabled:active:scale-100"
                  style={{ animationDelay: `${i * 55}ms` }}
                >
                  <div className="w-10 h-10 rounded-full bg-zinc-700 flex items-center justify-center text-[13px] font-bold text-zinc-200 shrink-0 select-none">
                    {initials(f.name)}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-white font-semibold text-[15px] leading-tight">{f.name}</p>
                    <p className={`text-xs mt-0.5 ${done ? "text-emerald-400" : "text-zinc-500"}`}>
                      {done ? `notified ${f.name.split(" ")[0]} to come to the gym` : gapLabel(days)}
                    </p>
                  </div>
                  {done ? (
                    <span className="text-emerald-400 text-sm font-semibold shrink-0">✓</span>
                  ) : (
                    <span className="text-zinc-400 text-xs font-medium shrink-0">
                      {sending === f.email ? "…" : "notify"}
                    </span>
                  )}
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
