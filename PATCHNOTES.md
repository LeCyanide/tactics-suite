# Patch notes

One section per version, newest first. `npm run release` publishes the section
for the version in `package.json`, and `/release` in Discord posts it. Write
for the people using the app: what changed for them, not what changed in the
code.

Under a version, each `###` heading becomes a header in the post and each list
item under it one note. Use `### Changelog` for what is finished and
`### In testing` for what is shipped but not settled.

Collect notes under `## Unreleased` and rename it to the version when releasing.

## Unreleased

### Changelog

- The update check now tells the update server which version you are on, so we can see how many copies run each version. It sends only the version number: no id, nothing about you or your PC

### New

- **Languages:** the app now speaks German, Spanish and French as well as English. Pick one under Settings → Appearance → Language; it switches straight away, and anything not yet translated stays in English

### Changes

- **Ship database:** updated for game update 15.11: New Jersey, Tōgasa, Rodina, Latouche-Tréville, Ōta, Nuit Polaire, Lodestar and New Jersey BF, plus Rodina, Tōgasa and Somers Golden
- **New Jersey (and BF):** her support consumables reach allies within 15 km, shown as her airstrike range
- **Replay reader:** damaged or deliberately malformed replay files are now refused with an error instead of using up memory or hanging the app

## 3.0.0

### Notes

- **Version 3.0:** the replay viewer now runs on the suite's own replay reader instead of a third-party one, a big change under the hood, hence the jump to 3.0
- Older replays are rebaked when you open them, which needs their game version still installed

### New

- **Battle panel:** score, cap progress, both lineups with health, and a kill feed with the game's kill icons, on a countdown battle clock
- **Replay videos in Discord:** `/render` with a replay attached turns it into a video of the battle, made by the same replay reader
- **Replay trails:** each ship's trail keeps its own colour

### Changes

- **Replay map:** ships out of sight keep their team colour and name, faded; sunk ships turn grey and keep their name
- **Replay map:** shell tracers are yellow with the front in the ammo's colour (AP white, HE orange, SAP red); names stay white, orange when a player disconnects

## 2.7.0

### New

- **Patch notes:** after an update, the app shows what changed the first time it starts. "Don't show again" turns this off; Settings → Updates turns it back on and has a View patch notes button for every version
- **Ship blueprints:** save a lineup of ships in the ship database (**+ Blueprint**, then switch ships on in the table). Pick it in the ship list and click the map to spawn the whole lineup; Esc cancels
- **Map picker:** type to search the map list
- **Ruler travel time:** start a ruler on a ship and it shows how long the ship takes to get there at top speed, with and without Engine Boost (the boost only lasts its real duration)

### Changes

- **Ship database:** updated for game update 15.10: 24 new ships, and corrected concealment, torpedo range, hydro and smoke values
- **Ship database:** top speed for every ship and Engine Boost duration and speed for 272, with corrected rudder shift and turning radius where they were out of date
- **Cursor position:** the grid square and position in the map's bottom-left corner can be hidden in Settings → Appearance
- **Memory optimization:** the app uses less memory and less work: moving the mouse over the map, editing and moving objects, and the Map Manager are all lighter, and maps are only kept in memory while a tab uses them
- **Undo:** keeps the last 50 steps instead of 100
- **Ship list:** tidier filters: radar, hydro and smoke are one Consumables filter (also in the ship database), the Nation filter is gone (search still finds nations), and the team picker comes last and names the default team
- **Text size:** pick S, M or L; new text starts at M
- **Shapes and arrows:** pick the kind from a small bar that opens beside the tool rail and stays open while you draw, instead of from the sidebar
- **Text tool:** clicking the map while a note is open finishes it instead of starting a new one; the next click starts the new note

### Fixes

- **Replay library:** when the same replay is in the folder twice, the copy that was already listed stays listed, and the new copy is the one reported as a duplicate
- **Ship database:** with a ruleset open beside the ship editor, the ship table no longer runs off the right edge or wraps ship names
- **Map Manager:** replacing a map image with one of the same file type now shows the new image on the page straight away, instead of the old one until a restart

## 2.6.0

### New

- Themes: Dusk, Aurora, Midnight, Nocturne and Dawn, next to the Standard dark and light themes
- Ship rulesets: a Duplicate button, to make a variant of a ruleset (different bans, say) without setting it up again
- Settings → Appearance: a ship icon scale from 0.5× to 1.5×, for the planner, replays and the overlay

### Changes

- Replay viewer: works with game update 15.10
- Snap to grid is removed

### Fixes

- Replay sidebar: shows the game folder in use, and says why a replay cannot be played
- The replay folder is now kept across restarts

## 2.5.0

### New

- Replay overlay: draw a replay's ship routes behind a tactics page on the same map
- Extract to plan: turn a moment of a replay into a tactics page with every ship in place
- Ship panel: ships can carry a note under their name, and their look can be reset to the team colour
- Ping drag: hold and drag on the map to leave a trail of pings

### Changes

- Replay playback: new controls, with the speed in a dropdown (1× to 20×, starting at 8×)
- Deleting a page now asks for confirmation
- Close all other page tabs at once from the tab bar
- Light UI changes across the app

## 2.4.0

### Changelog

- Closing a tab no longer deletes the page. Tabs are now a set of open pages for quick switching: click a page in the sidebar to open it as a tab, close tabs you are done with, and drag tabs into any order without changing the page list. Ctrl+Tab cycles through the open tabs, and their maps are loaded ahead so switching is instant. Delete a page from the sidebar
- Page tabs now show the folder a page is in, so "TEST – Okinawa" and "FINAL – Okinawa" can be told apart
- New: lineup check. The ruleset picked in the Ships panel now belongs to the page, and when the ships on it break the ruleset (too many per team, too many from a limited group, a ship it does not allow) a red "!" follows the page's name on its tab and in the page list. Hover it to see what is broken
- Settings → Share to Discord can point at a [self-hosted bot](https://github.com/LeCyanide/tactics-suite-discord-bot): enter its address, and the app checks it before switching. Leave it empty to use the built-in bot

## 2.3.0

### Changelog

- New (beta): Share to Discord. Connect your Discord account in Settings, then post a page straight from the export dialog
- Exported images of a page in a folder now carry the folder in their name

## 2.2.0

### Changelog

- Renamed: the app is now WoWs Tactics Suite. Your projects, maps and replays move over by themselves the first time it starts
- New: folders for tactical pages. Sort a project's pages into folders in the sidebar, or leave a page on its own. Pages and folders can be dragged into any order, and a right-click on a page moves it to a folder. Existing projects open as before, with all pages unsorted

### In testing

- Share a page straight to Discord from the export dialog

## 2.1.0

### Changelog

- New: rulesets. Add one to a project to limit ships by tier and class, ban individual ships, cap a group ("max 2 of these") and set a team size
- New: ship filter for radar and smoke
- KotS tournament cap layouts added
- Fixed: Standard select and Multi-select are now properly split
- Fixed: ships moved as a group no longer jump on top of each other
- Fixed: a ship's name and range rings now follow it while it is being dragged
- Fixed: replay render display issues in 15.9
- Fixed: switching pages no longer marks a saved project as unsaved

### In testing

- Share a page straight to Discord from the export dialog
