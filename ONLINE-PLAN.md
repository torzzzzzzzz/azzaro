# AZZARO online accounts: plan (not built yet)

Goal: friends find each other by name in Squad, and see who is online and what they're playing. Free, and nothing to look after once it's set up.

## Why Firebase (Spark plan)

- **Free:** the Spark plan has no card on file and no bill. It stops at its limits instead of charging.
- **Never pauses:** Supabase's free tier pauses a project after a week with no traffic. Firebase doesn't.
- **Limits are far above what a friend group uses:**
  - Firestore: 1 GiB stored, 50,000 reads and 20,000 writes a day.
  - Realtime Database (online status): 1 GB stored, 100 simultaneous connections.
  - Authentication (email and Google sign-in): no practical limit at this size.

## What AZZARO would store

| Where | Data | Who can read it | Who can write it |
|---|---|---|---|
| Firestore `users/{uid}` | name, nameLower, avatar (the avatar maker's picks), status line, main game | Any signed-in AZZARO user | Only that user |
| Firestore `users/{uid}/friends/{friendUid}` | when they were added | Only that user | Only that user |
| Realtime Database `status/{uid}` | online or offline, game being played, last seen | Any signed-in AZZARO user | Only that user |

Nothing else goes online: no clips, no play history, no Twitch or Discord sign-ins.

## How it works in the app

- **Sign in:** Squad shows "Create your AZZARO account" with email, or a Google button. AZZARO stays signed in on that PC.
- **Find a friend by name:** typing in "Find a friend by name" runs a prefix search on `nameLower` (`>= "mas"` and `< "mas\uf8ff"`, top 10). Each result shows the avatar, name and an Add button.
- **Online and Now playing:** when AZZARO opens, it writes `online` to `status/{uid}` and sets an on-disconnect hook to write `offline` and the last-seen time. The game tracker updates the `game` field while you play. Friend cards show a green dot and "Playing Fortnite".
- **Profile codes** keep working for anyone without an account.

## Security rules

Firestore:

```
rules_version = '2';
service cloud.firestore {
  match /databases/{db}/documents {
    match /users/{uid} {
      allow read: if request.auth != null;
      allow write: if request.auth != null && request.auth.uid == uid
        && request.resource.data.name is string && request.resource.data.name.size() <= 24;
      match /friends/{fid} {
        allow read, write: if request.auth != null && request.auth.uid == uid;
      }
    }
  }
}
```

Realtime Database:

```
{ "rules": {
  "status": { "$uid": {
    ".read": "auth != null",
    ".write": "auth != null && auth.uid == $uid"
  } },
  "inbox": { "$uid": {
    ".read": "auth != null && auth.uid == $uid",
    "$id": { ".write": "auth != null && (auth.uid == $uid || (!data.exists() && newData.child('from').val() == auth.uid))" }
  } },
  "clips": { "$id": {
    ".read": "auth != null && (data.child('to').val() == auth.uid || data.child('from').val() == auth.uid)",
    ".write": "auth != null && ((!data.exists() && newData.child('from').val() == auth.uid) || data.child('from').val() == auth.uid || (data.child('to').val() == auth.uid && !newData.exists()))"
  } }
} }
```

Since 4.3, `inbox` and `clips` carry clips sent between friends. A sent clip is stored in pieces under `clips`,
and the friend's AZZARO downloads it and deletes it. Clips are 25 MB at most, so the free 1 GB is plenty.

## One-time setup (about 10 minutes, done once by Mason)

1. Go to console.firebase.google.com and sign in with a Google account.
2. Click **Create a project**, name it `azzaro`, and turn **Google Analytics** off. Firebase starts every project on the free Spark plan. Don't upgrade it.
3. In **Build > Authentication**, click **Get started**. Turn on **Email/Password**, and **Google** too if you want a Google button.
4. In **Build > Firestore Database**, click **Create database**. Choose **Production mode** and a location near you, like `us-central`.
5. In **Build > Realtime Database**, click **Create database** with the same location, in **Locked mode**.
6. Paste the two sets of rules above into the **Rules** tab of each database, then click **Publish**.
7. In **Project settings > General**, under **Your apps**, click the **</>** (Web) icon. Name it `AZZARO desktop`, then copy the `firebaseConfig` block it shows.
8. Send the `firebaseConfig` block. Those values are public IDs, like the Twitch Client ID, so they're safe to share and to build into the app.

After that there's nothing to look after. Friends just download AZZARO and create an account in Squad.
