# Texas IORG Event Registration

A small static site for registering for Texas IORG events and paying online or by check.

- **Front end:** plain HTML, CSS and JavaScript, hosted on GitHub Pages. No build step.
- **Backend:** a Google Apps Script web app that saves registrations to a Google Sheet and sends emails.
- **Payments:** an online payment form, plus checks by mail.

```
index.html          event list
register.html       registration form and payment steps
thank-you.html      page shown after an online payment
404.html            page-not-found
config.js           public site settings
events.json         the events and their questions
assets/             styles and scripts
apps-script/Code.gs backend code (pasted into Apps Script)
bump-version.sh     refreshes the ?v= tags so browsers pick up changes
```

## Notes for maintainers

- Account details, addresses, keys and other settings live in the Apps Script project's Script properties, not in this repository. Don't add them here; this repository is public.
- Setup and operating instructions are kept with the organization's records, not in this repository.
- After changing `assets/`, `config.js` or an HTML page, run `./bump-version.sh` before committing.
- To change an event, edit `events.json`. The backend reads it again within about 5 minutes.

## Privacy

Registrations include names and parent contact details for minors. They are stored only in the organization's Google Sheet, never in this repository.
