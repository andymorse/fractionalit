# How to publish a blog post

1. Write the post in Markdown.
2. Name the file with its publish date: `2026-12-17.md`
   - Two posts on the same day? Add anything after the date: `2026-12-17-backups.md`
3. Upload it into this `blog` folder and commit.

About 6 minutes later it's live at `fractionalit.io/blog/2026-12-17`, it's listed on
`fractionalit.io/blog/`, and it's in the sitemap and RSS feed.

## Writing the post

- The first line, written as `# Your Title`, becomes the post title.
- The first paragraph becomes the summary on the blog page and in Google results,
  so make it a good one-or-two-sentence hook.
- Use `##` for section headings, `**bold**`, `*italic*`, `[link text](https://...)`,
  `- bullet` lists, `1.` numbered lists, `> quotes` and ``` code blocks.
- Images: upload the picture into this folder too, then write `![description](picture.jpg)`.

```markdown
# Three Things Every Small Business Should Do Before Year-End

Most of the breaches we clean up could have been stopped by an afternoon of work.
Here's that afternoon.

## 1. Turn on MFA everywhere

...
```

## Good to know

- To edit or fix a post, edit the `.md` file. To take one down, delete it.
- A date in the future is held back. It appears on the first deploy on or after that
  date, which means the next time anything is committed. Nothing publishes it on its own.
- A file that isn't named `YYYY-MM-DD.md` is ignored (this README included).
- HTML in a post is shown as text, not run.
