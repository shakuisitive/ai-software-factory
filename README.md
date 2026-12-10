# AI Software Factory

A full-stack course platform (think a mini Udemy) that is developed by AI coding agents working inside a "software factory": agents that explore, implement and review code, kept honest by automated checks and feedback loops.

The app itself is built with React Router, TypeScript, SQLite and Drizzle ORM. Work is planned as GitHub issues, picked up by agents, and verified by type-checking and tests before it's accepted.

## Features

- **Course platform:** courses organised into modules and lessons, with categories
- **Quizzes:** questions, options, attempts and graded answers
- **Teams and roles:** user roles and team membership
- **Coupons** and **video watch tracking**

## Software Factory

- **Agent-driven workflow:** GitHub issues act as the backlog for coding agents
- **Automated checks:** type-checking and Vitest tests gate every change
- **CI-run agents** _(in progress)_: running agents in GitHub Actions

## Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) v22+ (ships with npm v10+). This repo uses **npm**, not pnpm.
- [git](https://git-scm.com/)
- The [GitHub CLI](https://cli.github.com/) (`gh`), logged in
- [jq](https://jqlang.org/download/), used by some of the scripts
- On Windows, [WSL](https://learn.microsoft.com/en-us/windows/wsl/install) is recommended: some scripts are bash, and `.claude/skills` is a symlink

### Setup

```bash
git clone https://github.com/shakuisitive/ai-software-factory.git
cd ai-software-factory

npm install
npm run db:migrate
npm run db:seed
npm run dev
```

The app runs at `http://localhost:5173`. Use the floating DevUI panel to switch between users.

## Scripts

| Command               | Description                                  |
| --------------------- | -------------------------------------------- |
| `npm run dev`         | Start the development server                 |
| `npm run build`       | Build for production                         |
| `npm run test`        | Run tests with Vitest                        |
| `npm run test:watch`  | Run tests in watch mode                      |
| `npm run typecheck`   | Type-check the project                       |
| `npm run db:generate` | Generate a migration from the schema         |
| `npm run db:migrate`  | Run database migrations                      |
| `npm run db:seed`     | Reseed the database (drops and recreates it) |

## Tech Stack

- **Framework:** [React Router](https://reactrouter.com/) v8 with SSR
- **Language:** TypeScript 5.9
- **Database:** SQLite via [Drizzle ORM](https://orm.drizzle.team/)
- **Styling:** Tailwind CSS 4 + [shadcn/ui](https://ui.shadcn.com/)
- **Testing:** [Vitest](https://vitest.dev/)
- **Build:** [Vite](https://vite.dev/) 7

## Troubleshooting

### "Could not locate the bindings file"

better-sqlite3's native binding was never built, usually because `ignore-scripts=true` is set in your npm config. Rebuild it:

```bash
npm rebuild better-sqlite3 --ignore-scripts=false
```

## Acknowledgements

Built on a starter codebase by Matt Pocock / AI Hero.
