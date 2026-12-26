# AZZARO

A game launcher and streamer hub for Windows.

## Install

1. Download **AZZARO-Setup.exe** from the newest release on the Releases page.
2. Double-click it. AZZARO installs itself (no admin needed), adds a Desktop and Start menu shortcut, and opens.
3. Windows may say "Windows protected your PC" because the app isn't signed. Click **More info**, then **Run anyway**.

AZZARO updates itself: when a new release is out, it downloads in the background and asks you to restart. Your settings, clips and friends live in `%APPDATA%\AZZARO` and stay through updates and reinstalls.

## What it does

- **Games**: Play buttons that start games through their own launchers (Epic, Steam, Ubisoft Connect, Lunar Client, Battle.net, EA app, Riot Client or any .exe). Official game art loads from the store on your PC. Your own clip or picture can replace it per game. First-run setup finds your installed games by itself.
- **Game mode**: when you press Play, AZZARO hides to the tray and pauses everything, so your FPS stays where it should be. While any game runs, AZZARO also drops to below-normal priority and checks things less often.
- **Your own tabs**: start from groups like The Core, AMP or OTK, build your own tab of any streamers, and share it with a code.
- **Streamers**: Favorites, Archive, live status, stream previews, a mini player, and the newest YouTube videos, TikToks and X posts.
- **Search everything** (Ctrl + K): games, streamers, clips, YouTube videos and settings.
- **Clips**: connects to your Medal folder and adds new clips by themselves, with clip of the week. The clip player has a seek bar, skip buttons, speed, fullscreen and download, and you can send a clip to a friend so it shows up in their AZZARO.
- **Montage**: pick a game (R6, Rocket League, Fortnite, Valorant), a vibe and single clip or beat-cut, add songs from your own files, check the moments it picked, and it renders a tall 9:16 video for TikTok into Videos\AZZARO\Montages.
- **Squad**: animated avatars, free AZZARO accounts, finding friends by name, and seeing who's online and what they're playing.
- **Connect Twitch** with one button, and **Discord** status with nothing to set up.

## Build it yourself

```
npm install
npm run dist          # builds dist/win-unpacked
node tools/stamp.mjs dist/win-unpacked/AZZARO.exe build/icon.ico <version>   # names the exe AZZARO (needs: npm i resedit pe-library)
cd installer && makensis -DVERSION=<version> azzaro.nsi   # builds dist/AZZARO-Setup.exe
```

To release an update:

1. Bump `version` in package.json.
2. Build.
3. Upload `AZZARO-Setup.exe` and `latest.yml` to a new GitHub release named `v<version>`, and publish it.

Installed copies pick it up on their next start.

Game art is shown from Steam, Twitch and IGDB and belongs to its owners. It's loaded on the user's PC and never packed into the app. Icons by [Lucide](https://lucide.dev) (ISC License).


## Releasing a new version

GitHub builds and publishes every release by itself (see `.github/workflows/release.yml`).

1. Set the new version in `package.json`, for example `4.5.0`, and commit it.
2. Push a tag with the same number (`git tag v4.5.0 && git push origin v4.5.0`), or open Actions, pick "Release AZZARO", press Run workflow and turn Publish on.
3. GitHub Actions builds the one-click installer on Windows, writes `latest.yml`, and publishes release v4.5.0 as Latest. Installed copies of AZZARO then show "AZZARO needs to update".

To try a build without publishing, open Actions, pick "Release AZZARO", press Run workflow and leave Publish off. The installer is saved with the run for 14 days.
If a release for that tag already exists with AZZARO-Setup.exe on it, the workflow leaves it alone.
