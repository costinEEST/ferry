# Ferry

Send files, folders, text and links straight from one of your devices to another. Drop a file on the page on your laptop and download it on your phone or tablet, or share a file from Android's share menu and download it on your laptop.

- **Nothing is uploaded.** Files go directly between your devices over Wi-Fi or a hotspot, using WebRTC. Cloudflare only introduces the devices to each other.
- **Plain HTML, CSS and JavaScript.** There is no framework, no build step and no runtime dependency.
- **Free.** It uses the Cloudflare Workers Free plan, GitHub sign-in and the browsers' own push services. None of them need a card.

## Contents

- [What you need](#what-you-need)
- [Install and deploy](#install-and-deploy)
- [Automatic deploys](#automatic-deploys)
- [Add your devices](#add-your-devices)
- [Use it](#use-it)
- [How it works](#how-it-works)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)
- [Privacy and security](#privacy-and-security)
- [Configuration](#configuration)
- [Secrets](#secrets)
- [Development](#development)
- [Tests](#tests)
- [Project structure](#project-structure)
- [Credits and license](#credits-and-license)

## What you need

- [Node.js](https://nodejs.org) 22 or newer
- A free [Cloudflare](https://dash.cloudflare.com/sign-up) account
- A GitHub account. This copy is set up for [`costinEEST`](https://github.com/costinEEST)
- Chrome or Edge on the devices you want to share from. See [Limitations](#limitations) for other browsers

## Install and deploy

1. **Get the code and create the keys.**

   ```sh
   git clone git@github.com:costinEEST/ferry.git
   cd ferry
   npm install
   npm run setup
   ```

   `npm run setup` creates `.dev.vars` for your computer and `.prod.vars` for the live site. Both hold secrets, and Git ignores them. [Secrets](#secrets) explains what is in them.

2. **Deploy.**

   ```sh
   npx wrangler login
   npm run deploy
   ```

   Note the address it prints, such as `https://ferry.your-name.workers.dev`.

3. **Create the GitHub sign-in.** Open [GitHub > Settings > Developer settings > OAuth Apps](https://github.com/settings/developers) and choose **New OAuth app**.
   - Homepage URL: your address
   - Authorization callback URL: your address followed by `/auth/callback`

   Generate a client secret. Put the client ID and the secret in `.prod.vars`.

4. **Upload the secrets.**

   ```sh
   npm run secrets
   ```

   They are now stored in Cloudflare. Save a copy of `.prod.vars` in a password manager, then delete the file.

5. **Open your address and sign in.** Only the accounts in `ALLOWED_GITHUB_IDS` can. See [Configuration](#configuration) to change them.

To update later, pull the new code and run `npm install` and `npm run deploy` again, or set up [automatic deploys](#automatic-deploys). Then reload Ferry on every device. `npm run deploy` ends with "All files are live." once Cloudflare gives out every new file, which can take up to two minutes. Reload your devices after that. After updating from version 1.1 or older, you also have to sign in again.

## Automatic deploys

Once this is set up, merging to `main` puts the change live:

1. You open a pull request.
2. GitHub Actions runs the lint and every test (`.github/workflows/test.yml`). It has no secrets and can't deploy.
3. You merge the pull request.
4. Cloudflare Workers Builds sees the change on `main`, runs the quick tests, and deploys with Wrangler.

**Why this way?** Cloudflare makes and keeps the token that deploys, so none is stored in GitHub. The site delivers the code that handles your files, so anyone who can change `main` can change what your devices run. That is why the steps below protect it.

### Set it up once

Do the first deploy by hand, as in [Install and deploy](#install-and-deploy), and have `.github/workflows/test.yml` on `main`.

1. **Protect `main` first.** In the GitHub repository, open **Settings > Rules > Rulesets** and add a branch ruleset.
   - Enforcement: **Active**. Target: the default branch. Leave the bypass list empty
   - Turn on **Require a pull request before merging**, with 0 approvals if you work alone
   - Turn on **Require status checks to pass** and add `test`
   - Under it, turn on **Require branches to be up to date before merging**, so the tests cover what `main` will be after the merge
   - Keep **Block force pushes** on
2. **Connect the repository.** In the Cloudflare dashboard, open **Workers & Pages > ferry > Settings > Builds** and choose **Connect**. When GitHub asks, give Cloudflare access to this repository only.

   | Setting | Value |
   |---|---|
   | Git branch | `main` |
   | Build command | Leave empty |
   | Deploy command | `npm run lint && npm run test:unit && npm run deploy` |
   | Enable Preview Builds (under **Branch control**) | Off, so only `main` is built |
   | API token | Let Cloudflare create it |

   The `&&` matters: if a check fails, the deploy doesn't run. The Worker's name in Cloudflare must match `name` in `wrangler.jsonc`, which is `ferry`.
3. **Try it.** Merge a small change, then open the Worker's **Deployments** page, choose **View build history**, and check your site.

Leave the build variables empty. The site's own [secrets](#secrets) are already in Cloudflare, and a deploy keeps them. The browser tests run only in GitHub Actions, which is why `main` must require them.

The free plan includes 3,000 build minutes a month.

### Deploy by hand or go back

```sh
npm run check && npm run deploy   # deploys the files on your computer, if every test passes
npx wrangler rollback             # puts the previous version back
```

`npm run live` only compares the live site with the files on your computer. For another address, put it after the command: `npm run live -- https://ferry.example.workers.dev`, or set `FERRY_URL` for the deploy.

A rollback changes only the live site. Revert the change on `main` too, or the next merge deploys it again.

## Add your devices

1. Open your address on the laptop and sign in. The first device creates the pairing code.
2. Choose **Devices > Show pairing code**.
3. Scan the QR code with the phone's camera, sign in, then tap **Install**. Do the same on the tablet.
4. Turn on notifications on each device.

Installing is what puts Ferry in Android's share menu. It can take a minute to appear there.

## Use it

**From the laptop:** drop files on the page, paste them, or click to choose them. Pick **All devices** or one device under **To**. The other device gets a notification. Open Ferry there and tap **Download**.

**A folder:** drop it on the page, or click **Choose a folder**. Ferry packs it into one zip file on your device first and shows how far it is. You can send other things meanwhile, or cancel. The other device then gets it like any other file, and an interrupted transfer continues. Several folders become one zip file each, prepared one after the other.

**Text and links.** Click **Send text or a link** and type, or press Ctrl+V (Cmd+V on a Mac) anywhere on the page. If you copied a file, the file is sent and not its name. If the list is full, a typed text stays in the window. A pasted one waits under **Not sent yet**, and so does a typed one if you closed the window meanwhile. The text shows up on your other devices by itself while they have Ferry open:

- **Copy** puts the whole text on the clipboard, with its line breaks and spaces.
- **Open** opens the link, when there is one. With several links, press the one you want in the text. Only `http` and `https` addresses become links.
- **Save as .txt** makes a file called `Text.txt` of it.
- **Clear** removes it from this device.

**From the phone or tablet:** in any app, tap **Share** and choose **Ferry**. The file is offered to your other devices straight away. A link or text you share arrives as text, and a caption that comes with photos is shown right below them. Photos and their caption are always sent together, or wait together when the list is full.

**Where shares go.** Under **Devices > When you share from another app**, choose for each device:

- **Send to all my devices**, as long as you don't change it.
- **Ask me where to send.** Nothing is sent until you pick a device and press Send.
- **Send to the device I chose last**, which is the last device you picked under **To**. If it was removed, Ferry asks.

A share that waits remembers this. Reloading the page or changing the setting doesn't send it anywhere else, and the button always names where it will go. If nobody said where, for example because you were signed out or an older version kept it, Ferry asks.

The destination never gets wider by itself. When a share for one device expires or is discarded, that device stays chosen until you pick something else or reload the page. If the device is removed while you type a text, the text stays in its window and you choose again.

**Hiding what you sent.** The list of what you send shows the first words of each text, for up to a day. To show only "Text", tick **Devices > Hide text previews in the list of what I send**. This is only about the device you set it on. The other device still shows the text.

**When a share waits.** Ferry never drops a shared file without telling you. It keeps the file on the phone and shows **Not sent yet**, with a button to send it and one to discard it, when:

- you were signed out when you shared it, so it asks where to send it once you sign in
- your list was full, so only some of the files fitted
- you chose **Ask me where to send**, or the device you chose last was removed

**When a device is removed** while it is chosen under **To**, Ferry asks you to choose again and never sends to everyone instead. Files you add before you choose wait under **Not sent yet**.

**Whose file is it?** A file shared while signed out is shown to whoever signs in next in that browser. Once an account presses Send, it belongs to that account, also if it can't be sent yet, and no other account sees it.

**Interrupted downloads** continue from where they stopped, as soon as both devices have Ferry open again.

### Know that a file arrived whole

When everything has arrived, both devices compare the file. For a moment the page says "Checking…". Then the device that received it shows "✓ Verified — identical to the original" in green under the file, and the one that sent it shows "✓ Verified". If you sent it to several devices, it says which: "✓ Verified on Android phone and Tablet". Both stay for as long as the file is in the list. You don't have to do anything.

If the copy is not identical, Ferry throws it away and gets the file once more from the start. If that fails too, it stops and says so, also after you reload the page, until you press **Try again**. A copy that failed the check is never saved to your downloads.

"Not verified" means that the other device still has a page open from before version 1.6. The file arrived as it always did. Reload Ferry there to have the next one compared.

### See how your devices are connected

"Android phone online" at the top means that Ferry is open there and that both devices reach Ferry's server. It doesn't promise a direct connection: Ferry makes one for each transfer and closes it again.

While a file moves, a line under it shows the way it takes and how fast: "Direct, likely same network, 38 MB/s, about 2 min left".

Open **Connection details** on the page for more. For each of your other devices it shows whether Ferry is open there, whether the last direct connection worked and when, its delay and speed, and what went wrong last. **Test connection** connects to a device that has Ferry open, sends five tiny messages and closes again. It touches no files and needs no other step on that device.

**Copy details** puts all of this on the clipboard as plain text, for a bug report.

| Word | Meaning |
|---|---|
| Direct, likely same network | The addresses of both devices start with the same numbers, as in most homes. That is a strong hint and no proof: a VPN or a divided network can look the same |
| Direct | The devices reached each other without anything in between. It may still be the same network: browsers often hide the addresses that would show it |
| Not known | The browser didn't say |

## How it works

```mermaid
sequenceDiagram
    participant L as Laptop
    participant C as Cloudflare Worker
    participant P as Phone
    L->>C: Encrypted offer: file name and size
    C->>P: Same offer, or a push notification if Ferry is closed
    P->>C: Encrypted request with connection details
    C->>L: Same request
    L->>P: The file, directly over Wi-Fi or the hotspot
    L->>P: The fingerprint of the original
    P->>L: Whether the stored copy has the same one
```

1. **Sign-in.** GitHub confirms who you are. The Worker checks your account's numeric ID against the allowed list and sets a signed cookie. It asks GitHub for no permissions and doesn't keep the token.
2. **Finding each other.** Each GitHub account has its own Durable Object, the hub. Devices keep a WebSocket open to it. It knows the device names and who is online, and passes on messages it can't read.
3. **Pairing.** The pairing code is a random 128-bit key that only your devices hold. File names and connection details are encrypted with it before they reach the hub.
4. **Transfer.** The receiving device asks for a file and says how much of it it already has. The sender reads the file in pieces and never gets more than 8 MB ahead, so a 1 GB file doesn't fill the memory. The receiver writes each piece to the browser's private storage, then hands the finished file to your downloads.
5. **Comparing.** WebRTC already notices a byte that changes on the way. This finds the rest: an original that changed before an interrupted download went on, or something stored wrongly. Before the file goes to your downloads, the receiver reads its stored copy back from the start and works out a fingerprint, and the sender does the same with the original. Browsers can only hash with SHA-256 what is in memory as a whole, so Ferry hashes each block of 1 MiB, and then all the hashes together with the size. The result differs from what `sha256sum` shows for the file. The sender hashes what it reads for sending, so it reads only what the other device already had a second time. In a test between two browsers on one laptop, comparing 300 MB took about a second. A phone takes longer.
6. **Folders.** A background worker reads the files of a folder piece by piece and writes the zip file directly to the browser's private storage, so neither a large file nor the zip file is ever in memory. Folders inside it, empty ones, names in any alphabet and file dates are kept. Photos, videos and other files that are compressed already go in as they are, since compressing them again takes long and saves nothing. The zip file is deleted when you remove or cancel it, and after a day. It is only offered when it is complete: if a file changes or can't be read meanwhile, Ferry stops and names it. If the finished zip file can't be opened for a moment, Ferry keeps it and tries again.
7. **Text.** A text travels like a small file called `Text.txt`, over the same direct connection. The other device fetches it by itself and shows it. The words never go through the hub.
8. **Notifications.** The Worker sends a standard Web Push message. The file name in it is encrypted with your pairing key, so the push service can't read it. For a text it only says "Text from Laptop", never what is in it.
9. **Share menu.** Android gives the shared file to Ferry's service worker, which keeps it on the phone until the page has offered it. The file isn't uploaded.
10. **Updates.** Just after a deploy, Cloudflare can give out some old files next to new ones, and such a mix may not start. So browsers don't cache Ferry's own files, and a small script that runs first gets all of them again when Ferry can't start: twice at most, then it says so. For offline use, the service worker keeps a complete set only if every file has the fingerprint that belongs to its version, and a type that the browser accepts. Each set has its own place, so an update that fails leaves the set before it as it was. A kept file that is right is never written again. A page that works is never reloaded by this.
11. **Removing.** What you remove is noted before anything else. A large file takes a moment to store, and a removal has to wait for that. If you close the page meanwhile, the browser forgets the removal, so Ferry reads its note and finishes it the next time it opens.

**Accounts are kept apart.** Everything Ferry stores in a browser belongs to one GitHub account: files, pairing keys and device ID are in a separate database and folder for each. If someone else signs in on the same browser, they start empty, and a page left open for the first account disconnects.

**After a day, files go.** An offer ends 24 hours after you added the file, also while the page stays open. Received copies are cleared from Ferry's own storage after the same time. Files in your downloads folder are yours and stay.

## Limitations

- **Both devices need Ferry open while a file moves.** Nothing is stored in between. A notification can reach a closed phone, but the sending device must still have Ferry open when the phone asks for the file.
- **There is no relay.** If the network keeps your devices apart, as guest Wi-Fi and some hotspots do, the transfer can't happen. Different networks sometimes work, but it isn't guaranteed.
- **Both devices need internet access** to find each other, even though the file itself normally stays on your local network.
- **Phones pause pages in the background.** Ferry keeps the screen on during a transfer. If you switch to another app, the transfer may stop and continue when you come back.
- **The list holds 100 files, folders and texts at a time.**
- **A folder needs space for its zip file** on the sending device, until you remove it or a day passes. Ferry checks this first, counting as if nothing could be compressed.
- **A folder can hold 10,000 files and folders,** not counting the folder itself. Each one takes some memory while the zip file is made, however small it is, and many more would be too much for a phone. Send the parts of a larger one separately. The size of the files doesn't matter for this.
- **Keep the page open while a folder is prepared.** If it closes, add the folder again. After that the zip file is kept, also when the page closes.
- **Empty folders** are kept when you drop a folder, and with **Choose a folder** in Chrome and Edge. Firefox and Safari leave them out when you choose a folder, so drop it there instead.
- **Some names change in the zip file,** because they mean something else on Windows: `\` becomes `_`, and so does the colon in a name that starts like a drive, such as `C:`. If two names would become the same, Ferry stops and says which.
- **Names that differ only in capital letters** (`Photo.jpg` and `photo.jpg`) or in how an accent is stored are both in the zip file, but macOS and Windows usually keep only one of them, or ask, when they unpack it.
- **Symbolic links, permissions and other details of the system** are not kept in a zip file. The other device has to unpack it, and very large ones need a tool that knows ZIP64, as current systems do.
- **A text can be up to 100 kB**, about 100,000 letters. A longer one arrives as a file to download. So does any text on a device that still has a page open from before version 1.3.
- **The check covers the copy in Ferry's own storage.** What the browser then writes to your downloads folder can't be read back by a web page.
- **For a folder, the zip file is compared,** from the finished zip file on. The files in it carry their own checksums, which programs check when they unpack it.
- **A received file takes its space twice** until you clear it or a day passes: once in Ferry and once in your downloads.
- **One tab at a time** can send and receive on a device.
- **Up to 20 devices** for each GitHub account.
- **iPhone and iPad** can use the page, but iOS doesn't let web apps appear in the share menu. Notifications there need the app on the Home Screen.
- **Private windows** may not be able to save large files.

## Troubleshooting

| What you see | What to do |
|---|---|
| Only the header, and an empty page | The browser has files of two versions. This could happen just after an update, up to version 1.6.1. Press Cmd+Shift+R, or Ctrl+Shift+R on Windows and Linux. On a phone, reload once version 1.6.2 or newer is live. Don't clear the site's data: that deletes the pairing. |
| "Ferry couldn't start" | It already tried to get all of its files again. Wait a minute, then press **Try again**. Nothing that is stored on this device is lost. |
| "No direct connection could be made" | Use the same Wi-Fi or hotspot on both devices, not guest Wi-Fi. If a browser hides the device's address, Ferry says so under the file and names the device where you have to press **Allow local connections**. See below for why it asks for the microphone. |
| "The other device didn't answer" | Its page is probably asleep. Look at Ferry there with the screen on, or reload it. |
| "This device lost its connection to Ferry's server" | It may only have been for a moment, while the devices were finding each other through the server. Try again. If it happens again, check the internet connection on this device. |
| "The connection ended early" | Someone cancelled it, or a device went to sleep or changed networks. Keep Ferry open and the screen on, then try again. A file continues where it stopped. |
| "The connection was made, but then nothing came through" | The same. If it happens again, move closer to the Wi-Fi or use a hotspot. |
| "What arrived was not identical to the original, twice" | Nothing was saved. Try again. If it happens again, add the file again on the other device, and check that no program is changing it. |
| "This browser couldn't delete…" | It is no longer offered or shown, but its record is still in this browser. Ferry tried three times, and tries again when you open it. If it is back after a reload, remove it again. |
| "This browser couldn't delete its first copy of…" | A file from the share menu is on offer, but the copy that waited is still in this browser. Ferry deletes it when it opens again, or when you remove the file. |
| "This browser couldn't store…" | Free some space on this device, then press **Try again**. Ferry starts no download that it can't keep a record of, so that it never fetches a file again and again. |
| "Not verified. The other device has an older Ferry." | The file arrived, but the page on the other device is from before version 1.6. Reload it there. |
| "… has an older Ferry now, which can't check this file" | The download began with a check, so Ferry doesn't finish it without one. Reload Ferry on the other device. Or cancel, and download the file again without a check. |
| "Ferry is not open there any more" | Open Ferry on the other device. |
| "Ferry needs a reload there" | The page on the other device is from before version 1.5. Reload it. |
| "The other device has just done a test" | Wait a few seconds. |
| "This device had no address to offer" | Check its network connection. A VPN or a browser extension can also cause this. |
| Chrome or macOS asks to find devices on your local network | Allow it. On a Mac you can change it in **System Settings > Privacy & Security > Local Network**. |
| Ferry isn't in the share menu | Install it from Chrome's menu, open it once, and wait a minute. |
| "This list is too long for the older version of Ferry" | The other device still has a page open from before an update. Reload Ferry there. |
| No notifications | Open **Devices** and check that they are on. Then check the browser's and Android's settings for Ferry. |
| "That GitHub account is not on the list" | Add its ID to `ALLOWED_GITHUB_IDS` and deploy again. See [Configuration](#configuration). |
| "This site has no GitHub keys yet" | Fill in `.prod.vars` and run `npm run secrets`. If you deleted that file, see [Secrets](#secrets). |
| "Your sign-in changed" | Someone signed in or out in another tab, or your sign-in ended. Reload to continue. |
| "Pair this device" | Scan the QR code from a paired device. If you have none left, choose **Start again with a new code**. |

**Why the microphone?** Browsers hide a device's local address from web pages, and on some networks that stops the connection. They reveal it to pages that may use the microphone. Ferry asks only when you press **Allow local connections**, turns the microphone off at once and records nothing.

One of the two devices can be enough, because the other one then finds it. How long it lasts depends on the browser:

| Browser | When it shows the address |
|---|---|
| Chrome, Edge | As long as the permission lasts. "Only this time" ends some time after you leave the page |
| Firefox | Only if it remembers the permission. Allow the microphone for good in the question |
| Safari | Until you reload or close the page. Then press the button again |

If the microphone is blocked for Ferry, the browser doesn't ask any more. Change it in the browser's settings for this site.


## Privacy and security

- File names and connection details are encrypted with your pairing key (AES-256-GCM). Files are encrypted by WebRTC (DTLS). Because the connection details are sealed, the server can't put itself in the middle.
- The server can see your GitHub username, device names, which devices are online, when they message each other, and their public IP addresses.
- **Connection details** stay in the memory of the page. They are never sent anywhere, and are gone when you close the page or sign out. **Copy details** leaves out names, addresses, files and keys.
- The server also delivers the page's code, so you are trusting your own Cloudflare account.
- All tabs in a browser share one sign-in. When it changes, tabs opened for another account disconnect, stop their transfers and clear what they show.
- Signing out turns off notifications on that device. Your files and pairing stay in that browser for when you sign in again, and other GitHub accounts can't open them through Ferry. Someone who can use the browser's developer tools could, so clear the site's data on a computer that isn't yours.
- **If you lose a device,** choose **Devices > Show pairing code > Replace this code**, then pair the others again. To sign it out as well, [change `SESSION_SECRET`](#change-a-secret). That signs out every device.

**Coming from version 1.0?** It didn't record which account its files belonged to. Ferry offers them only to an account whose other devices use the same pairing code, and only after you confirm that they are yours. Unclaimed files are deleted after a day.

## Configuration

`wrangler.jsonc`:

| Setting | What it does |
|---|---|
| `ALLOWED_GITHUB_IDS` | Numeric IDs of the GitHub accounts that may sign in, separated by commas. Set to `3479248`, which is `costinEEST`. Each account gets its own set of devices. If the list is empty, nobody can sign in. Run `npm run deploy` after a change. |

Find the ID of an account with `gh api users/NAME --jq .id`, or open `https://api.github.com/users/NAME` and look for `"id"`. Ferry uses IDs because a username can be changed and then taken by someone else.

Limits and timings, such as the 24 hours and the 100 files, are in `public/constants.js`. How fast a device may send messages and notifications is in `src/constants.js`: a device that goes far over it is disconnected and connects again after a pause. These counts are kept in memory, so they start again after a deploy or when your devices have been quiet for a while.

## Secrets

### What they are and where they come from

| Secret | How it is made | What it is for |
|---|---|---|
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | GitHub creates them for your OAuth app, and you paste them in. The ID is public, the secret is not | Prove to GitHub that a sign-in request comes from your site |
| `SESSION_SECRET` | `npm run setup`: 32 random bytes | Signs the sign-in cookie, so nobody can forge one. The server keeps no list of sessions |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | `npm run setup`: a P-256 key pair | Sign notifications, so push services accept them only from your site. The public key is sent to your browsers |
| `VAPID_CONTACT` | Optional, you write it | A `mailto:` or `https:` address for push services to contact you. Without it, Ferry gives your site's address |

`npm run setup` makes its keys on your computer with Node's cryptographic random generator. It never overwrites an existing file, and `.dev.vars` and `.prod.vars` get different keys, so a leaked test key doesn't affect the live site.

The client ID and the public VAPID key aren't secret. They are kept with the rest so that there is one file to upload.

**If one leaks,** [change it](#change-a-secret):

- `GITHUB_CLIENT_SECRET`: someone could pose as your OAuth app to GitHub. Generate a new one on the OAuth app's page, upload it, then delete the old one there.
- `SESSION_SECRET`: someone could forge a sign-in as you. They still couldn't read your file names without the pairing key.
- `VAPID_PRIVATE_KEY`: someone who also has a device's push address could send it notifications as Ferry.

The pairing key that encrypts file names isn't in this list. Your devices make it and share it through the QR code, and the server never receives it.

### Where they are stored

| Place | Used by | Notes |
|---|---|---|
| Cloudflare Worker secrets | The live site | Encrypted. You can replace a value but not read it back. `npm run deploy` leaves them as they are |
| `.prod.vars` | `npm run secrets` only | Plain text, readable only by your user account, ignored by Git. Not needed after the upload |
| `.dev.vars` | `npm run dev` only | Plain text, readable only by your user account, ignored by Git. Keep it if you develop Ferry |

**Why Cloudflare Worker secrets?** The Worker is the only thing that needs these values, so they are kept where it runs, and out of the code and the Git history.

- **GitHub Actions secrets** are for workflows that run on GitHub. Ferry's workflow only runs tests, which need no keys, and Cloudflare does the [automatic deploys](#automatic-deploys).
- **Cloudflare Secrets Store** is for sharing secrets between several Workers. Ferry is only one.

**Why delete `.prod.vars`?** It is an unencrypted copy that any program running under your account can read. Save it in a password manager first: neither Cloudflare nor GitHub shows a secret again.

### Change a secret

These work without `.prod.vars`. Wrangler creates and immediately deploys a new Worker version containing the updated secret. You don't need to run `npm run deploy` separately.

```sh
# Asks for the new value
npx wrangler secret put GITHUB_CLIENT_SECRET

# Makes a new random value and signs every device out
openssl rand -base64 32 | npx wrangler secret put SESSION_SECRET

# Lists the names, never the values
npx wrangler secret list
```

If you change a secret this way, update your password manager copy too. The `SESSION_SECRET` command never shows its value, so remove the old one from your copy. If you need to upload that copy later, add a new random value first. The two `VAPID` keys only work as a pair, so change them together. Each device then needs to open Ferry once before it gets notifications again.

**Careful with `npm run secrets`:** it replaces every live secret listed in `.prod.vars`. If you deleted the file, `npm run setup` makes one with new keys and empty GitHub lines. Uploading that as it is breaks sign-in and signs every device out. Restore your saved copy instead.

## Development

```sh
npm run dev        # http://localhost:8787
npm run lint       # check code style and common mistakes with Biome
npm run lint:fix   # the same, and fix what can be fixed
npm run stamp      # after changing a file in public: write the new fingerprints into public/sw.js
npm run check      # lint, then every test
```

To sign in on localhost you need a second GitHub OAuth app with the callback `http://localhost:8787/auth/callback`. Put its keys in `.dev.vars`.

[Biome](https://biomejs.dev) is set up in `biome.json`. It lints and formats the JavaScript, CSS, HTML and JSON, and skips `public/vendor`.

## Tests

```sh
npx playwright install chromium   # once
npm test                          # everything
npm run test:unit                 # unit and server tests, a few seconds
npm run test:e2e                  # browser tests, about nine minutes
```

| Folder | What it covers |
|---|---|
| `test/unit` | The fingerprint of a file, the rules for folders, offers, shares and expiry, encryption, sessions, storage for each account |
| `test/server` | The real Worker and Durable Object: access rules, accounts kept apart, pairing, limits, push |
| `test/e2e` | Separate browsers as separate devices: accounts, the share menu, text and links, folders (the zip files are opened with `unzip`), what the page says about compared files, devices and failed connections, connection details and tests, comparing files that were damaged, resumed or interrupted, data between this version's page and that of 1.2.0, a browser that updates from 1.2.0 with its service worker and stored data, updates in which old files are mixed with new ones, a large file that is cut off and resumes, notifications, blocked networks |

GitHub and the push service are replaced by stand-ins, so the tests need no keys. GitHub Actions runs everything on each pull request and on `main`.

Options for the browser tests:

- `CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"` uses an installed browser.
- `SIZE_MB=1000` sends a 1 GB file. The default is 300 MB.
- `SHOTS=folder` saves screenshots in a folder that exists. `VERBOSE=1` prints the browsers' messages.

The tests can't stand in for real Wi-Fi, a real hotspot or a real Android share menu. Try each of those once on your own devices.

## Project structure

| File | What it does |
|---|---|
| `src/worker.js`, `src/session.js` | Sign-in and routing |
| `src/hub.js` | Durable Object: device list, and messages between devices |
| `src/push.js` | Web Push |
| `src/limits.js` | Limits on how much a device can send |
| `src/constants.js` | Values only the server needs |
| `public/constants.js` | Limits, timings and codes shared by the page, the service worker and the server |
| `public/utils.js` | Small helpers shared by all of them |
| `public/app.js` | The interface, and what happens when you send and receive |
| `public/queue.js` | The rules for what is on offer, to whom and for how long |
| `public/text.js` | The rules for texts, links, captions and the words of notifications |
| `public/store.js` | Storage in the browser, separate for each account |
| `public/crypto.js` | Pairing codes and encryption |
| `public/hub.js` | The page's connection to the hub |
| `public/folders.js`, `public/zipper.js` | Reading a folder, and the worker that packs it into a zip file |
| `public/connection.js` | Reading how two devices are connected, and saying it in plain words |
| `public/transfer.js`, `public/disk.js` | Direct transfer, resuming, writing to disk, comparing |
| `public/fingerprint.js` | The fingerprint of a file |
| `public/sw.js` | Share menu, notifications, offline shell |
| `public/repair.js` | Runs first. Gets all files again when they don't fit together |
| `scripts/setup.mjs` | Creates the keys |
| `scripts/stamp.mjs`, `scripts/live.mjs` | The fingerprints in `sw.js`, and waiting until a deploy is live |
| `.github/workflows/test.yml` | Runs the lint and tests on GitHub |
| `test/helpers` | Test server, a network that gives out old files, browsers and push receiver |

## Credits and license

Ferry is in the public domain. See [LICENSE](LICENSE).

`public/vendor` holds three works with their own licenses: [zip.js](https://github.com/gildas-lormeau/zip.js) 2.29.0 by Gildas Lormeau (BSD-3-Clause), [QR Code Generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase (MIT), and the [Overpass](https://github.com/RedHatOfficial/Overpass) typeface (SIL Open Font License).
