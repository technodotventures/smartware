# Proposal: find words in every language

Status: **needs a decision from the maintainers.** Nothing has been changed.

## The problem

The word splitter only knows a-z and 0-9. Notes in Cyrillic, Arabic, Hindi, Chinese or Japanese produce no words, so word search
can't find them. "José" becomes "jos". `coverage` is also always 0 for those questions, so a `min_coverage` threshold hides
correct answers. `tests/consumers/local.test.js` lists this as a gap.

## Why the loop can't fix it

`smartware/text.py` is frozen because the engine, the baselines and the benchmark all use it. Changing it moves every score at once,
so new results can't be compared with the current 84.134. A person has to approve a new starting point.

## Suggested change

1. Split on Unicode letters, marks and digits instead of a-z, after normalising the text (NFKC).
2. Match with and without accents, so "Jose" finds "José".
3. Chinese, Japanese and Thai don't put spaces between words. Index overlapping pairs of characters. This needs no dictionary.
4. Leave English stemming and stop words alone, so plain English text gives exactly the same words as today.
5. Make the same change in Python and TypeScript. Both must use the same Unicode tables, or they will disagree on rare characters.

## The new baseline

1. **Before the change,** add a frozen test set in at least six languages, with a held-out half. Record today's score on it.
2. **Prove English is safe.** Compare the words from every English benchmark text before and after. List each difference; most should be
   accented names.
3. **Rerun everything in one go:** the engine and every baseline, on the current benchmark. Record the new number beside 84.134.
   Don't replace it.
4. **Decide the bar in advance.** Suggested: English drops by no more than 0.1, no consumer check fails, parity stays at 0, and
   the new language set improves on its held-out half.
5. Change the frozen file in one commit, by hand and with both approvals. Later cycles compare with the new number.

Existing stores need no migration for the words themselves, because the word index is rebuilt when a store is opened. Two things to
check: vectors from the default encoder, which are built from words, and `min_coverage` values that apps have already chosen.

## Decisions

1. Do we want this before 2.0 ships? It is easier before, because no one has chosen a threshold on 2.0 yet.
2. Which languages must the test set cover? Native readers should check the questions.
3. Is a drop of up to 0.1 in English acceptable?
