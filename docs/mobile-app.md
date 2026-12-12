# Mobile app

Chat with your bots, answer their questions, watch their computers and take calls from your phone.

## Install

- iPhone, iPhone Duo and iPad: [App Store](https://apps.apple.com/app/rakazo/id6801531099).
- Android: [Google Play](https://play.google.com/store/apps/details?id=com.rakazo.app).

You can also choose **Get the mobile app** from the account menu in the web or desktop app.

## Sign in

Sign in with your rakazo.com account. To use your own server instead, tap **Use a custom server** on
the sign-in screen and enter its address. For a server on your local network, follow
[Connecting a phone on the same network](./self-host-clients.md#connecting-a-phone-on-the-same-network);
over Tailscale, follow [Connecting a phone over Tailscale](./self-host-clients.md#connecting-a-phone-over-tailscale).
To connect to the desktop app's **This computer** server, turn on **Phone access** in desktop
**Settings → Computers** and scan the QR code or paste the pairing link under
**Use a custom server → Pair with computer**; see
[Desktop "This computer" servers](./self-host-clients.md#desktop-this-computer-servers).

Custom servers you switch to or away from are listed on that screen (the five most recent are kept,
counting the one in use; press and hold one to remove it). Mobile keeps each server's sign-in on
the device, and you can stay signed in to multiple accounts and switch between accounts and saved
servers from the inbox title menu or Settings. See
[Apps and clients](./self-host-clients.md#connect-mobile-clients).

## What you can do

- Chat with bots and groups, attach photos, files or camera shots, and talk instead of typing.
- Answer questions and [approvals](./approvals.md), and save credentials a bot asks for.
- Open a bot's profile to see its **Computer** and settings, or go to **Routines** to
  [create or edit a routine](./routines.md#on-mobile).
- Take control of a bot's computer, with an on-screen keyboard.
- Call a bot, or answer when a bot calls you. See [Voice and calls](./voice-and-calls.md).
- Connect apps, manage skills, models, voice, approvals, chat apps and your vault from Settings.
- Export a bot or group chat as a Markdown file from the bot's profile or group settings.
- On Android, turn on **Let bots read app usage** under **This phone** in Settings to ask a bot how
  much time you spent in an app today.
- On iPhone, turn on **Let bots read Apple Health** under **This phone** in Settings, then choose
  what to share in Apple's Health sheet. See [Apple Health](#apple-health).

The first time you send something, the app asks permission to share it with the AI services your
server uses. Review or withdraw it later in **AI data sharing** in Settings.

On an iPad, an unfolded iPhone Duo or an Android tablet, the chat list stays beside the open chat.

Turn off **Haptics** in Settings if you don't want touch feedback.

## Apple Health

The iPhone uploads what you share to your own server: sleep, workouts, steps, distance, energy,
heart rate, heart rate variability, breathing rate, blood oxygen, cardio fitness, weight and body
composition, for up to 92 days per upload. A bot answers from that copy, so it can answer while the
phone is locked or closed, and a scheduled routine can include it in a morning briefing. When you
ask in chat with Rakazo open on the phone, the bot first asks the phone for a fresh read and waits
about ten seconds for it.

A bot reads Health only when all of this holds:

- Only you can read the chat. That is your own private chat with the bot, which a bot has when
  **Conversations** in its settings is **Private per member**, or the bot's shared chat while you
  are the only member of its Space. Nobody else ever reads a private chat, so inviting people
  changes nothing about it.
- You allowed that bot. No bot may read Health until you do. The switches list your bots that
  have a chat only you read: under **This phone** on the iPhone, and under **Bots that can read
  Apple Health** in **Settings → Computers** on web, with what has synced per metric.
- The bot is yours, and the run is your own message in the app or a scheduled routine of yours
  in that chat. Webhooks, watches, chat apps, other bots and other members never read it.
- The bot runs on a model your server reaches on your own network: Rakazo's local models, or an
  OpenAI-compatible endpoint on a private address or a host listed in
  `RAKAZO_OPENAI_COMPAT_PRIVATE_HOSTS`.

Once a shared chat holds Health answers, its Space takes nobody else until you clear that chat:
an invite link can't be made or accepted, nobody can be added, and an admin can't remove you from
the organization, since that hands your Space to them. Making the bot private doesn't lift this,
because the shared chat comes back when the bot is shared again.

A chat that received Health answers stays on such models. A turn there on a hosted model fails
with a message that says so, hosted backup models are skipped, and the chat is left out of semantic
memory. Clearing the chat lifts this.

Nothing else on the server carries the answers off your network either:

- Searching or reading history across chats skips a chat that holds Health answers, unless the
  search runs in a chat that holds them too, on a model on your own network.
- An action a bot takes in a run that may read Health is checked by your approval model only if
  that model is one of Rakazo's local models. Otherwise you are asked.
- Such a run does not query or save to the memory service.
- A message from such a run to another bot, a group, another person's agent or a cloud agent
  waits for your approval each time, and is refused in a Space set to never ask.
- So does a note such a run saves to memory or suggests for the bot's memory, since other chats
  read memory. The approval shows the text.

Turning the switch off on the phone stops uploads and reads at once. **Delete** under **Apple
Health data on this server** removes the synced copy, on the web or on any of your phones, along
with the answers the server kept for each read. Each phone that still shares Health learns of it
on its next sync and uploads its history again. Chats keep what bots already said, so clear a
chat to remove that too. Health values are stored as plain numbers that only your account can
read, so protect the database's disk and backups as you do for the rest of your data. They are
not part of an account export or a Space transfer: the phone uploads them again after it pairs
with the new server.

## What stays on web and desktop

- [Teach a task](./skills.md#teach-a-task-by-showing-it).
- [Using your own computer](./desktop-app.md) with bots.

## Notifications

Bots notify you when they finish or need input, controlled per bot with
**When it finishes or needs input** in its settings.

On iOS, Live Activities show bots at work on the Lock Screen and in the Dynamic Island.
They are unavailable with the App Store build connected to a self-hosted server; see
[the APNs requirements](./self-host-clients.md#mobile-incoming-calls).

On Android, **Notifications** in Settings also lets you choose which kinds you get, including a live
working status while a bot runs.

## Shortcuts and Siri

On iPhone, Rakazo adds actions to Shortcuts, Siri and the Action button:

- **Message Bot** and **Ask Bot**: send a message. Ask Bot also returns the reply.
- **Record Message**: talk, then pause or press again to send it to the bot whose chat you opened last.
  Progress shows in the Dynamic Island and on the Lock Screen.
- **Open Bot**, **Start Voice Chat** and **Run Routine**.

On Apple Watch, you can speak to a bot from any chat, and the **Talk to Bot** shortcut can be
assigned to the Action button on Apple Watch Ultra.

## Share to a bot

On iOS, open another app's share sheet and choose **Rakazo** to share text, a link, images or files.
Pick a bot to open the chat with the shared content in the draft, then review it before sending.

On Android, share text, images, audio, video, PDFs or files from another app to Rakazo.
Pick a bot to open the chat with the shared content in the draft, then review it before sending.
