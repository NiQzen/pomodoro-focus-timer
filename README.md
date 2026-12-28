# Pomodoro Focus Timer for Stream Deck

![Pomodoro Focus Timer](images/cover.png)

A Pomodoro timer that is a pleasure to look at. Focus for 25 minutes, take a short break, and after every four focus sessions take a long one. The key shows a countdown ring that drains smoothly as the time runs out, digits that roll into place every second, and a dot for each finished session. On Stream Deck +, turn the dial to set the time and see when the session ends on the touch strip.

Works on keys on every Stream Deck. The dial and touch strip need a Stream Deck +. Windows 10 and 11. **Free and open source.**

## Install
1. Download [**PomodoroFocusTimer.streamDeckPlugin**](https://github.com/NiQzen/pomodoro-focus-timer/releases/latest/download/PomodoroFocusTimer.streamDeckPlugin) from the [latest release](https://github.com/NiQzen/pomodoro-focus-timer/releases/latest).
2. Double-click the file and confirm the installation in Stream Deck.
3. Drag **Pomodoro Timer** or **Statistics** from the action list onto a key or a dial.

The plugin is not on Elgato Marketplace, so it does not update itself. To get a new version, download it here and open it; your keys, settings and statistics stay. Choose **Watch → Custom → Releases** on this page to hear about new versions.

## The Pomodoro rhythm
Focus → short break → focus → … → long break, then it starts again. Each phase has its own color: red for focus, green for a short break, blue for the long break. A dot fills in for every finished focus session of the round.

![Focus, break, repeat](images/cycle.png)

## Several timers
Every key and dial picks **Timer A, B, C or D** in its settings. Keys and dials on the same timer share one countdown; each timer has its own **name** (for example *Work*, *Study* or *Tea*), its own lengths and auto-start settings, and runs on its own. The name shows on the key, on the touch strip and in the notification ("Study: Focus session done"). Sound, notifications, the last-minute warning, the daily goal and the statistics are shared.

![Several timers](images/timers.png)

## Presets
Pick **Classic 25/5**, **Long 50/10**, **Deep work 90/20** or **52/17** in the settings, or set your own lengths. Every key and dial follows the preset you pick.

![Presets](images/presets.png)

## Smooth to the second
Everything moves at 30 frames a second: the ring drains smoothly, a small comet sweeps around once a minute, every second rolls in, colors cross-fade between phases, a burst of color marks a finished focus session and a gentle pulse tells you it is time to go on. A stopped or paused timer sends no updates at all. If you prefer, **Animation → Calm** updates only once a second.

![Smooth animations](images/smooth.png)

## On the dial
| On the dial | What it does |
|---|---|
| **Turn** | Stopped: sets the session length (1 minute per step). Running or paused: adds or takes away minutes |
| **Press** | Start / pause |
| **Hold** (0.6 s) | Resets the current session |
| **Tap** the touch strip | Skips to the next phase |
| **Touch and hold** the strip | Starts over from the first focus session |

The touch strip shows the phase, big rolling digits, the clock time the session ends, the session dots, today's count and a progress bar with light moving along it.

![Dial controls](images/dial.png)

![Touch strip on the Stream Deck +](images/touch-strip.png)

## Actions
The plugin has two actions in the Stream Deck action list:
- **Pomodoro Timer**: the timer, on keys and on the Stream Deck + dial
- **Statistics**: your last 7 days, today and streak, on keys and on the Stream Deck + dial (see below)

## Keys
In a Pomodoro Timer key's settings, choose what a press does:
- **Start / pause** (hold the key to reset the session)
- **Skip to the next phase** (hold to start over)
- **Reset this session** (hold to start over)
- **Add minutes** (1 to 30)

Keys and dials on the same timer always agree, so a start key on one page and a skip key on another control the same countdown.

![Keys](images/keys.png)

## Never miss the end
- **Last-minute warning**: in the last minute the ring turns amber and blinks, and the key says *ALMOST DONE*. A soft sound can play too (off by default)
- **Chime**: Bell, Chime or Digital at the end of each phase, with its own volume
- **Windows notification**: "Focus session done · Your 5 min break has started. Today: 4 of 8." It shows up under the plugin's own name, so you notice even when you aren't looking at your Stream Deck

![Warning, chime and notification](images/never-miss.png)

## Statistics
Every finished focus session is counted with its minutes. Drag the **Statistics** action from the action list onto a key or a dial: it shows bars for the last 7 days with your daily goal line. Press the key to switch to today, the last 7 days and your streak. On a dial, turn to go day by day (up to 120 days back): the day you land on is lit and its sessions and minutes show on the left, and the row of bars slides along like a mixer. Press the dial or tap the strip for the totals; the views slide into each other. The settings show today, the last 7 days and your streak (days in a row with at least one focus session). Today's count turns gold when you reach your daily goal.

![Statistics](images/stats.png)

## Settings
Each timer (A–D) has its own name, preset, lengths and auto-start settings. The rest is shared by all timers.
| Setting | Default |
|---|---|
| Timer | A (each key or dial) |
| Name | none (per timer) |
| Preset | Classic 25/5 |
| Focus | 25 min |
| Short break | 5 min |
| Long break | 15 min |
| Long break after | 4 focus sessions |
| Start breaks on their own | On |
| Start the next focus session on its own | Off (the key pulses and shows READY) |
| Daily goal | 8 focus sessions (0 = none) |
| Last-minute warning | On |
| Soft sound in the last minute | Off |
| Windows notification | On (with a test button) |
| Chime | Bell, Chime, Digital or Off, with a volume slider and a Play button |
| Animation | Smooth (30 fps) or Calm (once a second) |

The settings also show today, the last 7 days and your streak, with buttons to reset today's count or clear the history.

## Keeps running
Every timer runs on the clock and is saved, so it keeps going when Stream Deck or the PC restarts. If a session ended while Stream Deck was closed, that timer moves on to the next phase.

![Every Stream Deck](images/every-deck.png)

## Requirements
- Windows 10 / 11, Stream Deck 7.1 or later
- Any Stream Deck for keys; Stream Deck + for the dial and touch strip

No account, no internet connection, no administrator rights. No data leaves your computer. The chime is played with Windows' own sound player, and notifications use Windows' own notification system.

## Build from source
The plugin is plain Node.js without any dependencies; Stream Deck brings its own Node.js to run it. You need Windows PowerShell, and Node.js 20 or later for the test.

```powershell
powershell -ExecutionPolicy Bypass -File build.ps1 -Version 1.0.0
node tools/test-e2e.js
```

The first command writes `dist\PomodoroFocusTimer.streamDeckPlugin`. The second runs the built plugin against a fake Stream Deck; it takes about a minute and a half, plays a few quiet chimes and shows a few Windows notifications.

| Path | What it is |
|---|---|
| `src/plugin.js` | The whole plugin: timers, drawing (SVG), sound, notifications |
| `src/ui/inspector.html` | The settings page |
| `src/manifest.json` | Stream Deck manifest; `build.ps1` fills in the `{{…}}` values |
| `tools/test-e2e.js` | End-to-end test |
| `tools/make-icons.js`, `tools/make-svgs.js` | Draw the icons and the default key images |

## Release notes

### 1.0.0
- First public release, free and open source: up to four independent timers (A–D) with their own names and lengths; Pomodoro timer with focus, short break and long break (after every N focus sessions); presets (Classic 25/5, Long 50/10, Deep work 90/20, 52/17) in the settings; last-minute warning with an optional soft sound; Windows notification at the end of each phase; Statistics action for keys and the dial (last 7 days, today, streak); countdown ring, rolling digits, seconds comet and session dots at 30 frames a second; Stream Deck + dial to set and change the time, start, pause and skip; keys for start / pause, skip, reset and add minutes; chime at the end of each phase (Bell, Chime, Digital) with volume; daily goal and today's count; the timer keeps running after a restart.

## Support
Found a bug or have an idea? [Open an issue](https://github.com/NiQzen/pomodoro-focus-timer/issues). This is a free project, so answers can take a while.

## More from NiQzen
GPU control, monitor brightness, Premiere Pro editing, meeting keys and more: see [niqzen.com](https://niqzen.com) or [NiQzen on Elgato Marketplace](https://marketplace.elgato.com/@niqzen?extension=plugins).

## License
Copyright © 2026 NiQzen. The code is released under the [MIT License](LICENSE). The pictures of Stream Deck devices in `images/` are based on Elgato's press images and are not covered by it.

Windows is a trademark of Microsoft Corporation. Stream Deck and Elgato are trademarks of Corsair Memory, Inc. This plugin is not affiliated with, sponsored or endorsed by Microsoft, Corsair or Elgato. "Pomodoro Technique" is a registered trademark of Francesco Cirillo; this plugin is not affiliated with or endorsed by him.
