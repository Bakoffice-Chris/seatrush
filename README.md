# SeatRush

Ticketing with 3-minute seat holds, an admin portal and Stripe Checkout. One event per install, with multiple show dates.

## Run locally (Node 22.13 or newer in the 22 line)
1. `npm install`
2. Copy `.env.example` to `.env`. Set `ADMIN_PASSWORD` (10+ characters) and your Stripe **test** secret key.
3. Webhook: install the Stripe CLI, run `stripe listen --forward-to localhost:3000/webhook`, and put the `whsec_...` value in `.env`.
4. `npm start`
5. Open http://localhost:3000/admin (any username, your password). Add a show date, load seats (or copy them to more dates) and turn payments on.
   Use **Export and print tickets** for a CSV or printable tickets. Print at 100% scale from a computer.
6. Buy at http://localhost:3000 with test card 4242 4242 4242 4242, any future date and any CVC.

`npm test` runs the checks against a simulated Stripe.

## Event pictures
Admin > **Event picture**: choose the show date, pick a JPEG or PNG and upload. It appears on the buyer page and printed tickets.

## Seat layout
Admin > **Left / Center / Right layout** loads all three sections at once. Sections whose names start with Left, Center or Right
appear side by side below the stage (audience's view); any other section, such as Balcony, appears underneath.

## Door sales
Admin > **Box office**. Select unsold seats, choose cash, card or comp, then print. Card payments are taken on your own card reader;
the app only records them. Needs a connection to the server. Hide a show from sale to stop online sales; the box office still works.

## Deploy on Railway
1. Push this folder to a **private** GitHub repo and create a Railway service from it (or run `railway up`).
2. Attach a volume to the service with mount path `/data`.
3. Add variables `ADMIN_PASSWORD` and `STRIPE_SECRET_KEY` (test key first).
4. Under Networking, generate a domain, then redeploy. (For a custom domain also set `BASE_URL`.)
5. In Stripe, add a webhook to `https://your-domain/webhook` for `checkout.session.completed` and `checkout.session.expired`.
   Add its signing secret as `STRIPE_WEBHOOK_SECRET`.
6. Open `https://your-domain/admin`. Keep one replica.

## Going live
- Host on one always-on server with a persistent disk (not serverless). Use HTTPS and set `BASE_URL`.
- In the Stripe Dashboard add a webhook to `https://your-domain/webhook` for `checkout.session.completed` and `checkout.session.expired`.
- Never commit `.env` or share your secret keys.

## Not built yet
Ticket delivery (email/QR), QR scanning at the door (check ticket codes against the CSV), refunds (use the Stripe Dashboard), multiple events, taxes and fees,
admin user accounts, rate limiting and bot protection (anyone can currently hold seats with repeated new sessions), backups.
Orders marked REVIEW were paid without a matching hold: refund or reseat them by hand.
