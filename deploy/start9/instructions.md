# Mostrifier on StartOS

1. Open the **Mostrifier** Web UI via Launch UI.
2. Go to **Channels**:
   - Enable **WhatsApp** and scan the QR code using WhatsApp → *Linked Devices* (no paid API required).
   - Optionally enable **Telegram** and paste your bot token from `@BotFather`.
3. Go to **Nodes & Relays** to monitor all discovered Mostro nodes or pin specific node `npub`s.
4. Go to **Routes & Alerts** to create one or more notification routes (WhatsApp group/contact or Telegram channel/group, currencies, buy/sell filter, language, and auto-delete).
5. Click **Start Bot** in the top bar.

All configuration, SQLite tracking state, and WhatsApp Linked Device credentials are persisted in `/data` and automatically included in StartOS backups.
