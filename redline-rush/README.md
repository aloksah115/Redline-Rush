# Redline Rush

A 2D night-highway racer. Dodge traffic, score by distance and close passes.

- **Solo** with a shared leaderboard
- **2 Players** on one keyboard
- **Online rooms** for up to 4 drivers: invite link, ready-up, host start, 3-2-1 countdown, live standings, emotes, lobby chat, rematch

Everyone in a room races through the same traffic. The server relays each driver's position and score and decides who the host is. Traffic is generated on every device from a shared seed.

## Deploy on Render

1. Put this folder in a GitHub repository (the `node_modules` and `data` folders are ignored by `.gitignore`).
2. On Render choose **New > Web Service** and pick the repository.
   - Runtime: **Node**
   - Build command: `npm install`
   - Start command: `npm start`
   - Health check path: `/healthz`
   
   Or choose **New > Blueprint** and Render reads `render.yaml` for you.
3. Open the URL Render gives you (for example `https://redline-rush.onrender.com`). The server listens on the `PORT` Render provides, and WebSockets work on the same URL.

## Play with friends

1. Open your Render URL, press **Play online**, type your name and press **Create room**.
2. Press **Copy link** and send it to your friends. The link carries the room code, so they only enter a name and press **Join**.
3. Friends press **I'm ready**. When everyone is ready the host presses **Start race**.

Anyone with the link can join, with no accounts needed. Rooms hold up to 8 people, and the first 4 in the roster race while the rest spectate until the next round.

## Notes

- **Free plan sleep:** Render's free web services go to sleep when idle and take a short while to wake. Open the URL yourself before inviting friends. A restart also closes any open rooms.
- **Leaderboard storage:** scores are written to `data/scores.json`. On the free plan that folder is wiped on restart. For lasting scores attach a Render disk and set the `DATA_DIR` environment variable to its mount path.
- **Run it on your own computer:** `npm install` then `npm start`. It reads `PORT` and defaults to 3000.
- **Fair play:** each device simulates its own car, so this is built for friends, not for competitive anti-cheat.
