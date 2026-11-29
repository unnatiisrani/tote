# DoraHacks submission text

**Track:** AI Assistants & Work

**One-liner:** Pick and pack orders from your Google Sheet on Even G2: one tap per pick updates your stock, and a short shelf becomes a customer note Claude drafts for you to approve.

**Description:** Tote is for small online sellers who run their shop from a Google Sheet. At packing time it reads every open order and turns them into one pick list, sorted the way you walk your shelves. At each shelf the glasses show what to take and which orders it's for, and one tap marks it picked and lowers the stock in your Sheet. When a shelf has fewer than the Sheet says, hold and say "only two". Tote gives what's there to the oldest orders, corrects the stock, and Claude drafts a note to each customer left short. Then you pack box by box, approve each note with one tap, and send it yourself from your phone with the WhatsApp or email link Tote leaves in the Sheet. Every change is logged in the Sheet, nothing is sent without you, and customer names never reach the AI. Built with the Even Hub SDK, the Google Sheets API and Claude.

**Feature requests for Even:**

1. Expose the glasses' speech recognition to third-party apps. Today apps get raw PCM and must bring their own.
2. Add a native number picker, or stepper container, for counts such as "how many are on the shelf".
3. Add scroll actions to the simulator's automation API, which today has click, double click and long press.
4. Return a reason when `setLocalStorage` or `audioControl` resolves `false`.
5. Allow a larger or bold style for one line of a text container, so the current pick can stand out.

## Checklist

- [ ] The repo is public, with an MIT licence and a complete README
- [ ] The demo video (at most 3 minutes) is uploaded and linked in the README
- [ ] Track: AI Assistants & Work
- [ ] One-liner, description and feature requests pasted in
- [ ] Optional: a view-only copy of the sample Sheet linked from the README
- [ ] Optional: `tote.ehpk` built after checking every URL in `dist/` against the whitelist
- [ ] After submitting, open the entry page and check every link
