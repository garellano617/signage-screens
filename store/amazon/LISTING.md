# Premier Signage: Amazon Appstore listing (Amazon Signage Stick)

Copy each part into the Amazon Developer Console. Pictures are in this folder.

## App details

- **App title:** Premier Signage
- **Category:** Business
- **Customer support email:** service@precom.net
- **Customer support website:** https://signage.precom.net
- **Privacy policy URL:** https://signage.precom.net/privacy

## Availability & pricing

- Free app (businesses pay Premier Computer for the service separately; no in-app purchases)
- Countries: United States (add others if you sell there)

## Description

**Short description**

Show your business's menus, specials and promotions on your TVs, and change them from your phone or computer.

**Long description**

Premier Signage turns your TV into a digital sign for your restaurant, store or office.

Install the app on your Amazon Signage Stick, then connect it to your Premier Signage account with the 6-character code on the screen. From then on, everything is managed from the Premier Signage portal on your phone or computer: what each TV shows, when, and how it looks. Changes reach your screens within 30 seconds.

What you can show:
- Menus, price lists and daily specials that take turns on screen
- Your own pictures and videos, with a background behind everything
- Text, shapes, a scrolling ticker and animated effects (snow, confetti, fireworks…)
- Live widgets: clock, weather, countdown, news headlines and QR codes
- Holiday backgrounds that switch on and off by themselves on the dates you pick
- One design across several screens with channels, or one big picture across a video wall

Built for businesses:
- Keeps playing from saved content if the internet drops
- See each screen's status and a live screenshot from the portal
- Proof-of-play reports
- English, Spanish and Portuguese

A Premier Signage account is required. Accounts are set up by Premier Computer. Contact service@precom.net.

**Product feature bullets** (one per line)

- Turn any TV into a digital sign for menus, specials and promotions
- Connect the stick to your account with a 6-character code
- Change what every screen shows from your phone or computer
- Pictures, videos, text, tickers, widgets and animated effects
- Scheduled holiday backgrounds that switch on and off by themselves
- Keeps playing from saved content if the internet drops
- Screen status, screenshots and proof-of-play reports in the portal

**Keywords**

digital signage, menu board, signage, restaurant menu, display, kiosk, business display, promotions, retail signage, TV menu

## Content rating questionnaire

Answer **No / None** to every question (no violence, mature content, gambling, user chat, location sharing or ads). It collects device information for the business that owns the screen; see the privacy policy.

## Device support (Signage Stick)

- Target **Fire TV Stick 4K Max (2nd Gen)** only. Amazon Signage isn't listed as its own device; Amazon's Signage team says to target this one.
- **Allow Amazon to Apply DRM: No.**
- Upload the APK from GitHub: Actions → Player app → latest successful run → **signage-player-amazon** (unzip it; upload the .apk inside).

## Pictures in this folder

| File | Use |
|---|---|
| icon-512x512.png | Large icon (512 × 512) |
| icon-114x114.png | Small icon (114 × 114) |
| firetv-icon-1280x720.png | Fire TV app icon (1280 × 720), if the console asks for one |
| screenshot-1.png … screenshot-5.png | Screenshots (1920 × 1080) |

## Testing instructions (paste into "Testing instructions")

The app needs a business account. Please use this demo account to connect the device:

1. Open Premier Signage on the device. It shows a 6-character code and a QR code.
2. On a computer or phone, go to https://signage.precom.net and log in:
   - Email: DEMO-EMAIL
   - Password: DEMO-PASSWORD
3. Tap **Screens**, open **Review TV**, tap **Connect TV**, and type the code from the device.
4. Within a few seconds the device shows the demo design (specials, text and a scrolling ticker).
5. To see a change arrive: tap **Design this screen**, change a word, tap **Save**. The device updates within 30 seconds.

Notes for the reviewer:
- The QR code and the login page are sign-in only. Accounts are created by Premier Computer, not from the device.
- The app has no in-app purchases or ads, and does not use the Amazon Appstore SDK.
- Back on the remote returns to the device's home screen.

## Before you submit: make the demo account (once)

In the portal, as your staff admin:
1. **White Label & Clients → + New client** named "Amazon Review", untick "Also add them to billing", Number of screens: 2.
2. Open the client → **Screens → + Add screen → Set up now, connect the TV later**, name it **Review TV**. Open **Design this screen → Templates**, pick **Daily deal** (or any), **Save**.
3. Open the client → **Logins → + Add login**: an email you choose for the reviewer (it doesn't need to receive mail) and a password without < or &, role **Editor**.
4. **Edit** that login and tick **"Don't ask this login for a code"** so the reviewer isn't asked for an emailed code.
5. Put that email and password in the testing instructions above.

## After Amazon approves the app

Email **signage-support@amazon.com** with the app name (Premier Signage), the version number, and the Amazon Appstore link, plus their filled-in "CMS App Release Form" (from signage.amazon.com/support/cms-support). Don't attach the APK. Amazon then puts it on Signage Sticks, usually within 5 business days.
