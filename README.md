# Direct Message Exporter (Firefox)

**Disclaimer: The enitre project has been written by claude.**


Exports the Instagram DM conversation you are currently viewing to a local JSON and/or text file.

## Load it
1. Open `about:debugging#/runtime/this-firefox`
2. Click "Load Temporary Add-on…" and pick `manifest.json` from this folder
3. Log in at https://www.instagram.com, open a conversation (URL looks like /direct/t/123…/)
4. Click the toolbar icon, choose a time range, click Export

Files are saved to your Downloads folder. Nothing is sent anywhere except to instagram.com
(using your own logged-in session) to read your own messages.
