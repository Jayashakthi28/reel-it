# Scout quality gate

Before writing the output, run this check on each candidate:

1. **Pack fit.** Is the category copied from the pack's topic list? If not, drop it.
2. **Two opened sources.** Are there at least two `http(s)` URLs on different
   hosts, both actually read, both named, both tiered?
3. **Same story.** Do the sources support the same claim, or does the idea
   quietly merge two different stories?
4. **One why-now.** Can the timeliness be stated in one sentence with a date,
   event or specific change? "People are interested" is not why-now.
5. **One mechanism.** Does the idea have a single non-obvious turn the audience
   can repeat back? If it is a list, split it or drop it.
6. **Drawable.** Do the props and backgrounds come from the pack inventory, or
   is the one new prop simple enough for the prop artist?
7. **Not a repeat.** Does it duplicate a published reel, a reel in production or
   a plan item? The engine checks again, but do not depend on that.
8. **Honest score.** Would you defend each axis to an editor? Lower an axis
   rather than rounding up.

A candidate that fails 1, 2, 3, 4 or 5 is not written. A candidate that fails 6
may be written only with a `production_notes` note and a feasibility score of 5
or lower.
