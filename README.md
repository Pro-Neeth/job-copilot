# Job Copilot

Finds internships and new grad jobs that fit you, writes a tailored resume and cover letter for each one, and fills in the application in Chrome. You check it and press Submit. It runs on your own PC.

- **Finds jobs** from public job lists and company job boards, and filters out the ones you don't qualify for.
- **Tailors** a one-page resume and a cover letter to each posting, using only facts from your own resume.
- **Fills in applications** on Greenhouse, Ashby, Eightfold and Workday, including Workday accounts. For Lever, it gives you the answers to copy.
- **Tracks** what is ready, what needs you, and what you've submitted.
- **Never presses Submit.** Anything it doesn't know is left blank and listed for you.

> **Before you use it for yourself:** this was built for one person. Some answers are written into the code, including US citizenship, no visa sponsorship, school, major and graduation date. Follow [step 5 of the setup](#5-replace-the-built-in-answers) first, or it will put false answers on your applications.

## What you need

- Windows 10 or 11 (the Workday password is encrypted by Windows)
- [Node.js](https://nodejs.org) 24 or newer
- Google Chrome
- An LLM for the writing. See [Tailoring and backup](#tailoring-and-backup).
- A Gmail account, only if you want it to handle Workday's verification emails or read employers' replies

## Set it up

### 1. Install

```
git clone https://github.com/Pro-Neeth/job-copilot.git
cd job-copilot
npm install
```

### 2. Add your resume

Create a folder called `data`, and in it a file called `master-resume.json`. Put in everything the app may say about you, including projects that don't fit on one page. It picks the best parts for each job and never adds anything that isn't here.

```json
{
  "contact": {
    "name": "Sam Lee",
    "email": "sam@example.com",
    "phone": "555-010-0100",
    "linkedin": "linkedin.com/in/your-name",
    "github": "github.com/your-name"
  },
  "education": {
    "school": "Your University – Your City, ST",
    "degree": "B.S. in Your Major",
    "graduation": "Expected May 2027",
    "gpa": "3.80/4.00",
    "engineeringCourses": ["Course One", "Course Two"],
    "mathCourses": ["Course Three"]
  },
  "honors": [],
  "presentations": [],
  "interests": [],
  "skills": {
    "Languages": ["Python", "Java"],
    "Tools": ["Git"]
  },
  "experience": [
    {
      "organization": "Your Lab or Company",
      "role": "Research Intern",
      "topic": null,
      "dates": "June 2026 – Aug. 2026",
      "bullets": ["What you did, with the real numbers."]
    }
  ],
  "projects": [
    {
      "name": "Project Name",
      "dates": "Jan. 2026 – May 2026",
      "bullets": ["What you built and how it turned out."]
    }
  ]
}
```

You need at least 8 bullet points in total, and enough for more than a page works best. Write dates the way they are here, since Workday forms are filled in from them. Give clubs and activities a `"heading"` so they stay on your resume but aren't entered as jobs.

### 3. Add a cover letter you wrote

Save one as plain text in `data/cover-letter-sample.txt`. New letters copy its voice. They explain one or two pieces of your work instead of listing your resume, and leave out most of its numbers. A sentence that repeats a resume bullet is rewritten. The rules for this are in `src/voice.ts`, and written answers follow them too. Leave out your address and phone number, because the whole letter goes to the LLM. Tone, length and words to avoid are in `config/cover-letter.json`.

If employers ask for a transcript, save it as `transcript.pdf` in the project folder and it will be attached.

### 4. Choose which jobs it looks for

Edit `config/preferences.json`. It comes set up for machine learning, hardware and electrical engineering, so replace those with your own field.

| Setting | What it does |
|---|---|
| `graduation` | Your graduation month, like `2027-05` |
| `maxYearsExperience` | Skips jobs that ask for more than this |
| `internshipsPostedWithinDays` | Skips internships posted longer ago than this, or with no date. Delete the line for no limit |
| `fullTimePostedWithinDays` | The same for every other job |
| `tracks` | The kinds of jobs you want. `titles` are the words to look for, and more `points` ranks a track higher |
| `excludeTitles`, `seniorTitles` | Titles to skip |
| `lowerRankTitles` | Titles to keep but rank lower |
| `skills` | Raises jobs that mention these |
| `favoriteCompanies`, `blockedCompanies` | Companies to raise or skip |
| `apply.maxOpenForms` | How many filled-in forms wait for you at once when **Applications to do each time** is blank |
| `apply.agreeToRequired` | Set to `false` to tick required terms and sign yourself |
| `apply.maybesFrom` | When Best matches and saved jobs run out, **Start applying** goes on with jobs under **Possible** that scored at least this. Leave it out to stop there instead |
| `schedule` | How often it checks for new jobs |

Phrases match whole words, and `*` stands for any ending (`data scien*`). Changes apply at the next check.

### 5. Replace the built-in answers

Change these to match you:

| Where | What to change |
|---|---|
| `src/answers.ts` | `SCHOOL`, `MAJOR` and `wrongCampus`, the current employer answer, the sponsorship, work authorization and citizenship answers, and the facts in `askAnswers` |
| `src/workday.ts` | The fields of study in `entryAnswer` |
| `src/applicant.ts` | The default answers under **Your details**, such as your start date and pay, and the school named in the question about when you started |
| `src/score.ts`, `src/documents.ts` | Citizenship, graduation date and goals in the instructions |
| `src/evaluate.ts` | How jobs that need US citizenship are treated |

If you aren't a US citizen, or you need sponsorship, don't skip this.

## Use it

```
npm start
```

Open http://127.0.0.1:4310. Keep the terminal window open while you use it, and press Ctrl+C there to stop.

1. **Check for jobs** collects openings. The first check takes about 15 minutes, and jobs appear as they're found. After that it checks by itself while the app is open.
2. **Read descriptions** opens postings that came without a description, one page at a time per site.
3. **Score** judges each job against your resume, so the best matches come first. This step is optional. **Jobs to score** sets how many each press does, starting with the most promising, and blank means all of them. Each job in the lists says whether the app can fill in its form, gives you answers to copy, or leaves it to you, and you can filter by that.
4. Open the **Apply** tab and fill in **Your details**. Some answers are already filled in, such as "No" for a criminal record and for non-competes, so check every one.
5. For Workday jobs, save a password under **Workday account**, then press **Connect Gmail** and sign in once.
6. Press **Start applying** to go through the jobs, best first. It does Best matches and saved jobs, then the highest-scoring ones under **Possible**, except those that want someone already in a master's or PhD program. **Applications to do each time** sets how many each press does, and blank means all of them. With a number there, every form in the batch stays open for you, and it only waits if this PC runs low on memory. One that can't be prepared doesn't count. The numbers at the top show how many it has left to fill in, how many Best matches are yours to do, and how many more it could fill in under **Possible**. To do just one, open it and press **Apply to this one**. A popup shows the resume, cover letter and answers as they're written. Closing it doesn't stop the work, and **Watch** brings it back. Tick **Tell me when the whole batch is filled in** to get a notification at the end. Tick **Tell me when one is stuck or waiting for me** to get one when an application needs you, such as a sign-in or a question only you can answer, when one couldn't be prepared, or when the whole run is held up. The page has to stay open for both. To save time, the next job's form is opened and its resume and cover letter are written while the current form is being filled in. Workday jobs wait their turn, because their forms are behind a sign-in.
7. For each application, read **Needs you**, press **Show the form**, finish what's left, check the rest, and press Submit in Chrome.
8. Once the employer's page confirms it, the application moves to the **Applied** tab by itself. If it doesn't, press **I submitted it**.
9. In **Applied**, set each one's status as you hear back: assessment, interview, offer, accepted, rejected or withdrawn. **Undo** moves one back if it wasn't really submitted. With **Connect Gmail** done, the app can also read employers' replies and set these for you. See [Replies from employers](#replies-from-employers).

If a form has been closed, **Open and fill again** brings it back from your saved answers.

### Eightfold applications

Eightfold runs the careers pages of many large employers, at addresses ending in `eightfold.ai`. The app reads the employer's `robots.txt` first and only opens the form if it's allowed. Employers that want you to sign in first, or move the form to their own site, are left for you to do in your own browser. The app remembers them, so their other jobs are marked **Apply yourself**.

### Lever applications

Lever checks for programs when you press Submit and turns the app's Chrome away, and the app doesn't try to get past that. So it never fills in a Lever form. It opens the form to read the questions, writes the resume, cover letter and answers, closes it, and lists the job under **Set aside to finish in your normal browser**. These count toward a batch like any other, but don't take up one of the `maxOpenForms` places.

Press **Copy answers** on one of them. It has a link to the form, your files to download, and every question with your answer and a copy button. Tick boxes, agreements and signatures are yours to do. A question the form only shows after you answer another one won't be in the list. When you've sent it, press **I submitted it**, since the app can't see your normal browser.

If another site turns the app's Chrome away, **Copy answers** works for that one too.

**Check every form before you submit it.** Pay special attention to the uploaded files, pay, dates and yes or no questions.

### What the labels mean

- **Meets requirements:** nothing in the description rules you out.
- **Check requirements:** something needs your judgment, and the job lists what.
- **Requirements not read:** there was no description, so open the posting.
- **Filtered out:** kept in its own tab with the reason.

## How it answers forms

- **Pay:** uses the range in the posting. If there isn't one, it uses your numbers, about 20% higher in the Bay Area, New York City and Seattle.
- **Texts, newsletters, job alerts and contact about future jobs:** always declined.
- **Required terms and signatures:** agreed to and signed with your name, then listed so you can check them. It leaves a statement for you if it can't tell that it's true.
- **Gender, race, veteran status and disability:** skipped unless required. Then it uses your answer, or declines if you left it blank.
- **"Why this company?":** answered from the posting and your interests, in line with your cover letter. If an employer wants your own first draft, it leaves the essays for you.
- **AI rules:** if an employer asks applicants not to use AI, it writes nothing and fills in only your contact details. It never claims that AI wasn't used.
- **Assessments and CAPTCHAs:** left for you.

### Workday

Each Workday employer needs its own account. The app creates it with your saved password, opens the verification email, and carries on. Some employers let you apply without one, but Workday then keeps nothing and a form left open too long is lost, so the app creates the account there too. If you already have an account with a different password, it resets that password to the saved one and tells you.

Workday signs you out of a form that's left open for a while. The app notices, signs in again in the same tab and goes back to where the application was. It does that up to three times for each form. After that, press **Sign in again** when you're ready for it. If Workday then says you've already applied, and the form had been filled in with nothing left for you, it moves to the **Applied** tab.

Workday saves each page as a draft. If a page has a question only you can answer, finish it and press **Save and Continue**, and the app picks up from the next page. It stops at Review.

### Replies from employers

The app can read Gmail for what each company sent after you applied, and update the status in **Applied**: an assessment, an interview, an offer or a rejection. Turn it on in `config/preferences.json`:

```json
"followUps": { "enabled": true, "everyHours": 24, "lookBackDays": 90 }
```

- **Which emails are opened:** only ones sent by the company or by a hiring system such as Greenhouse, Ashby, Lever, Workday or HackerRank, and only if they arrived after you submitted. A company's name in the text isn't enough, since many are everyday words. One Gmail search is made per company, and your sent mail and chats are left out. Opening an email marks it as read in Gmail.
- **Which job it's about:** the title in the email, or the LLM's reading of it when the title is worded differently. If you applied to several jobs at one company and the email doesn't say which, no status changes. It's shown under each of them for you to read.
- **How it's read:** the LLM sorts each matching email (rejection, assessment, interview, offer, a receipt, or unrelated, such as a newsletter that mentions the company). Without the LLM, it goes by the email's wording.
- **What it changes:** statuses only move forward (applied, assessment, interview, offer), and a rejection closes an open one. Offers, acceptances, withdrawals and rejections are never changed. A status you set yourself isn't changed by an email that came before it. Each email is read once. Under each status, the app shows the latest email.
- **When:** every `everyHours` hours while `npm start` is running, and whenever you press **Check email now** in **Applied**. Applications older than `lookBackDays` days aren't searched. With the form window open it uses a tab behind the one showing; otherwise it uses a hidden Chrome that closes when it's done.

The status it sets is a best guess from one email. Check it when it matters.

## Tailoring and backup

This part needs an LLM. This implementation works with Claude, through [Claude Code](https://code.claude.com/docs) installed and signed in on your PC, so that the `claude` command works in a terminal. Finding and filtering jobs works without it, but scoring and applying don't.

It is used for five things:

- **Scoring** each job against your resume.
- **Tailoring** the resume and cover letter. On the resume it can only select, reorder and reword what's in `data/master-resume.json`, and a reworded line that adds a number, tool or claim is replaced with your original. A letter may also explain in general terms how that kind of work goes, so read it before sending.
- **Open questions** that the built-in rules can't answer. A drafted answer with facts that aren't yours is thrown out and left for you.
- **Backup** when a form is unclear. If a question has no readable label, or no option matches your answer, it is shown the text around that box and says what it asks for. The app still does the clicking, and lists these so you can check them.
- **Sorting employers' replies**, when `followUps` is on: rejection, assessment, interview, offer or unrelated.

The app clicks and types by fixed rules. The LLM never controls the browser.

In `config/preferences.json`, the `claude` section sets the models and how many jobs to score a day. `pauseAtPercent` pauses the work at that share of your plan's 5-hour limit, and it continues after the reset.

**To use a different LLM,** replace `createClaude` in `src/claude.ts` and change the model names in the `claude` section. Its `ask` function gets instructions, a prompt and a JSON schema, and must return JSON that fits the schema. Keep the shape of what it returns the same.

## Your privacy

- Everything about you stays in `data/` on your PC, which git ignores. So are PDFs, Word files and `.env` files.
- The LLM gets the job posting, your resume without your contact details, your sample cover letter, and the form questions it helps with. It also gets your answers under **Your details**, except your address and the personal questions.
- Your Workday password is encrypted by Windows for your login. It is only typed into employers' Workday sign-in and password reset pages.
- In Gmail, the app only opens Workday's verification and password reset emails, and only follows links to that employer's own Workday site. When you press **Check email now**, or with `followUps` turned on, it also searches for the companies you applied to, and opens emails sent by them or their hiring systems. Those emails go to the LLM to be sorted, and only the subject, sender, time and what it decided are saved.
- It uses its own Chrome profile, not your everyday one. Never share the `data/` folder: that profile stays signed in to your Gmail.

## Where the jobs come from

Everything comes from public pages. The app never signs in to a job search site to find jobs.

| Source | How it's read |
|---|---|
| Public lists on GitHub by [Simplify](https://github.com/SimplifyJobs) and [Jobright](https://github.com/jobright-ai) | Downloads the list files. They also show which companies to look at next |
| Company boards on Greenhouse, Lever and Ashby | Each service's public job feed, made for showing a company's openings |
| Workday employers | The job index the employer publishes, only where its `robots.txt` clearly allows it |
| Postings that came without a description | Opens the employer's page in Chrome and reads the text |

The same job from several places is merged into one, and a job closes when the company's own board no longer lists it.

**How it treats those sites**

- It says what it is (`job-copilot`) when it downloads lists and feeds, and doesn't hide that a program is controlling Chrome.
- It limits how fast it reads each site, and slows down when a site asks it to.
- Before opening a posting's page, it checks the site's `robots.txt` and skips pages that are off limits. Pages open one at a time per site, at least 2 seconds apart.
- If a site refuses, it stops reading there. It doesn't try to get around blocks or CAPTCHAs.

This repo contains no job data. Each person's copy collects its own and keeps it in `data/`. The lists it reads are set in `LISTS` in `src/sources/lists.ts`. Their names include the year, so update them each season.

This project isn't connected to any of these companies. Some sites and employers restrict automated reading or applications, so check their terms. How you use this is up to you.

## Work on the code

| Command | What it does |
|---|---|
| `npm start` | Runs the app |
| `npm run check` | Checks for jobs once, then exits |
| `npm run typecheck` | Checks types |
| `npm test` | Runs the tests in `test/` |

Tests depend on your own field, school and resume, so they aren't included. [TESTING.md](TESTING.md) has blank ones to fill in.

`src/` is the app and `web/` is the page you see. Set `JOB_COPILOT_DATA` or `JOB_COPILOT_PORT` to use a different data folder or port.
