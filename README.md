# TCG Ledger

A web app for tracking what a One Piece card collection cost, what it sold for, and what it's worth today.

**[Try the live demo](https://tcg-ledger-demo.netlify.app/)** (no sign-in needed)

This is a public showcase copy. The version we use every day is in a private repository.

![Dashboard with portfolio value, chart and totals](screenshots/dashboard.jpg)

## What it does

- **Tracks profit properly.** One item can have many purchases and sales, at different prices and on different days. Profit uses the average cost of every copy bought.
- **Shows market value.** Items link to TCGplayer products, and the value chart follows their recorded daily prices.
- **Finds cards fast.** Search by name, number, set or rarity, with a picture and market price for each result.
- **Keeps portfolios separate.** Each one has its own chart and totals, plus a combined view.
- **Works on a phone.** It can be added to the home screen and opened like an app.
- **Shares one ledger.** Everyone with the passcode sees the same data, stored in a Google Sheet.

| Card grid | Search | Phone |
|---|---|---|
| ![Card grid](screenshots/grid.jpg) | ![Card search](screenshots/search.jpg) | ![Phone layout](screenshots/phone.jpg) |

## How it works

```
tcgcsv.com ──> GitHub Actions ──> Google Apps Script + Sheet <──> index.html (Netlify)
(daily prices)  (scheduled job)    (storage and passcode check)     (the app)
```

| File | Purpose |
|---|---|
| `index.html` | The whole app: plain JavaScript, Tailwind CSS, and a hand-built SVG chart |
| `google-sheet-script.gs` | The back end: reads and writes the sheet, checks the passcode, stores prices |
| `price-job/` | The scheduled job that downloads prices and sends them to the sheet. In the private repository these files are in `.github/` |
| `demo-data.json` | The saved card list and prices used by the demo |

## Problems we worked through

- **Prices silently froze.** The price site started refusing requests from Google's servers, and the refusal message was being saved as the "last updated" date. The app now accepts only real dates and records why an update failed.
- **The refusals kept coming back.** We moved the download out of Google Apps Script and into a GitHub Actions job that identifies the app by name, as the price site asks.
- **A partial download could erase good prices.** The job and the sheet script both reject a price list that looks incomplete.
- **The price job shouldn't be able to see the ledger.** It has its own key, which can update prices but can't read or change anyone's cards.

## About the demo

With no sheet connected, `index.html` runs as a demo. The items are made up, card prices are a saved snapshot of five sets, and past prices are simulated. Changes stay in your browser.

To run it, serve this folder with any static web server and open `index.html`.

## Credits

Built by [GabrielSose](https://github.com/GabrielSose) and [gavinrosenberg](https://github.com/gavinrosenberg), using AI-assisted development with Claude Code.

Price data comes from [tcgcsv.com](https://tcgcsv.com), a daily copy of TCGplayer's prices. Card images are loaded from TCGplayer. This is an unofficial fan project, not affiliated with TCGplayer, Bandai or the owners of One Piece, and card names and artwork belong to their owners.

## Copyright

Copyright © 2026 the TCG Ledger authors. All rights reserved. The code is public so it can be viewed, not reused: please don't copy, redistribute or host it without written permission.
