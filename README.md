# Chess Tables
5 tables, live spectating, no accounts: visitors just type a name.

## Run on your own computer
Install Node.js 18 or newer, then in this folder:

    npm install
    npm start

Open http://localhost:3000

## Put it online free on Render
1. Create a free account at https://github.com and a new repository.
2. Choose "uploading an existing file" and drag in everything inside this folder (not the folder itself).
3. Create an account at https://render.com and sign in with GitHub.
4. Choose New > Blueprint, pick the repository and confirm. render.yaml fills in the settings.
5. Open the https://....onrender.com address it gives you and share it.

Free plan limits (check https://render.com/docs/free): the site sleeps after 15 minutes without traffic and takes about a minute to wake;
750 running hours a month; it can restart at any time, which clears games and tournaments.

## Tournaments
Press "New tournament" in the lobby. The creator is the host: picks the format and clock, then presses Start once 4 to 10 players have joined.
- Knockout: losers are out; after each round winners pick in the order they finished.
- King of the Table: winner stays and picks a challenger; 3 wins in a row wins.
- Two Lives: each loss costs a life; winners pick; last one standing wins.
- Bounty Race: win 2, draw 1, +1 for beating the leader; after 30/45/60 minutes the top two play a final.

The picker plays Black. No pick in 30 seconds means an automatic choice. No same opponent twice in a row unless nobody else is left.
In a tournament the white clock runs from the start. Draws are replayed at 3+2 with colours swapped (Bounty scores them instead, except in the final).
A player disconnected for 3 minutes is withdrawn.

## What is in it
- Rooms of 10 people with 5 tables each. New rooms close after 10 minutes empty; "Main" always stays. At most 100 rooms.
- Single games against a person or the computer (easy, medium, hard), with optional clocks, draw offers, premove and a captured-pieces score.
- The person who creates a room is its admin: background picture and removing people. "Main" has no admin.
- 8 tournament formats and 2 chess variants. "How it works" on the site explains each one.
- Avatars or uploaded pictures, chat per room and table, voice and video calls (up to 8 people).

## Good to know
- Everything is kept in memory: a restart or sleep clears rooms, games, pictures and chat.
- A disconnected player's seat is held for 60 seconds (3 minutes in a tournament).
- Anyone with the link can join. Chat, pictures and calls are not moderated.
- Calls need https. Audio and video go directly between browsers, so players can see each other's IP address.
- Some mobile and office networks block direct calls. A TURN relay fixes that: set TURN_URL, TURN_USER and TURN_PASS (these are sent to visitors' browsers).
- The computer opponent is modest, and weaker on a slow free server.
