# Table Companion for Foundry VTT

**English** · [Français](README.fr.md)

Link your Foundry VTT world to the **Table Companion** app, and invite your players from Foundry VTT.

Your players open their character on their phone or tablet. What they roll and spend in the app shows up in your world.

The module is free, and so is the app: [tablecompanion.app](https://tablecompanion.app).

## Install

1. In Foundry VTT, open **Add-on Modules**, then **Install Module**.
2. Paste this address in **Manifest URL**, then install:

   ```
   https://github.com/Heiiji/Table-companion-module/releases/latest/download/module.json
   ```

3. Open your world as Gamemaster and turn on **Table Companion** in **Manage Modules**.

## Link your phone

The **Table Companion** window opens by itself the first time.

1. Click **Create the Companion user**. The app connects to your world with it.
2. Scan the QR code with your phone's camera: the app opens.
3. In the app, open your table, then **Settings** and **Manage the Foundry link**.
4. Type the password shown in the window, then tap **Link**.

<img src="docs/images/create-en.png" alt="The window when the Companion user is missing: one large button creates it" width="400">

You only do this once per world.

## Invite your players

1. Open your table in the app.
2. In Foundry VTT, click **Invite players**, under the list of players.
3. Click **Show to players**: the QR code appears on the screen of everyone connected to the world.

Players scan it, or type the six-character code in the app.

<img src="docs/images/invite-en.png" alt="The window when the table is open: a QR code, the join code and the players in the app" width="400">

Playing on local Wi-Fi, without the online table? Show the QR code from your app instead.

## Something is wrong?

The button under the list of players turns gold when something needs your attention. Click it: the window says what is wrong and what to do.

| The window says                         | What to do                                                                             |
| --------------------------------------- | -------------------------------------------------------------------------------------- |
| The Companion user is missing           | Click **Create the Companion user**.                                                   |
| Open Foundry VTT over HTTPS             | The app cannot link over plain HTTP. Use your world's `https://` address.              |
| Is this phone yours?                    | Compare the code with the one in your app. Same code: **Link**. Otherwise: **Ignore**. |
| The app is disconnected                 | In the app: **Settings**, then **Manage the Foundry link**.                            |
| The app does not recognize this browser | In the app: **Settings**, **Manage the Foundry link**, then **Re-pair**.               |
| The app cannot see a sheet              | Click **Make the sheet visible**.                                                      |
| Open your table                         | Open it in the app: the invite comes back by itself.                                   |

**Lost the password?** Open **Link settings** at the bottom of the window, then **New password**.

**Never log in to Foundry VTT as Companion yourself**: it would disconnect the app.

Still stuck? [Tell us what the window says](https://github.com/Heiiji/Table-companion-module/issues).

## What works with your game

You need Foundry VTT 13 or later. Some features need Foundry VTT 14.

| Game system   | Foundry VTT | System version         |
| ------------- | ----------- | ---------------------- |
| Knight        | 13 or later | 3.58.33 or a later 3.x |
| Fifth Edition | 14 or later | 6.0.0 or a later 6.x   |
| Pathfinder 2e | 14          | 8.6.1 or a later 8.x   |

With another game system, you can still link the app and invite your players.

The app also works without Foundry VTT and without this module.

## Your data

- The Companion password is shown once, in your browser only.
- The app only listens to the phone you linked, and players cannot link one in your place.
- The invite is shown to the people you choose to show it to. It is not saved in your world.

## More

[What's new](CHANGELOG.md) · [Contribute](CONTRIBUTING.md) · [MIT licence](LICENSE) · [Third-party notices](THIRD-PARTY-NOTICES.md)

Table Companion is an independent project. It is not affiliated with or endorsed by Foundry Gaming LLC, Antre Monde Éditions, Paizo Inc. or Wizards of the Coast. Their names are only used to say what the module works with.
