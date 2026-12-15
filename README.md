# E-Commerce Platform (Modernization Monorepo)

> **Phase 2 Foundation:** Minimal `client/` (React + TypeScript + Vite + Tailwind CSS) and `server/` (Node.js + Express + TypeScript + Prisma + PostgreSQL) setup. Original static prototype files (`index.html`, `shop.html`, `styles.css`, `style2.css`, `script.js`, `img/`) are preserved untouched at the repository root.

## Prerequisites
- Node.js >= 20 (verified on `v26.14.0`)
- PostgreSQL 18 (local service or via `docker-compose.yml`)

## Environment Setup
1. Copy `server/.env.example` to `server/.env` and set `DATABASE_URL` to your PostgreSQL instance.
2. Copy `client/.env.example` to `client/.env`.

## Developer Commands (from repository root)
- `npm run install:all` — Install dependencies for `client/` and `server/`
- `npm run dev:client` — Start Vite frontend dev server (default `http://localhost:5173`)
- `npm run dev:server` — Start Express backend dev server (default `http://localhost:4000`)
- `npm run typecheck` — Run TypeScript type checks for both apps
- `npm run lint` — Run ESLint for both apps
- `npm run build` — Build both frontend and backend for production

---

## Original Static Prototype (`Simple E-Commerce Frontend`)

This repository originated as a **basic e-commerce front-end** built with **HTML and CSS**, demonstrating a static layout for an online store including navigation, product sections, recommendations, categories, and a footer.

### Static Prototype Structure
- `index.html` — Main homepage
- `shop.html` — Shop catalog page
- `styles.css`, `style2.css` — Stylesheets for layout and design
- `img/` — Image assets (`icons/`, `products/`, `u/`)

### Features
- **Header & Navigation:** Fixed header with location, language, customer support info, logo, menu, and profile icons.
- **Main Sections:** Accessories showcase, Recommendations, Categories grid, Last Viewed & Top Sellers, and Choose Style highlights.
- **Footer:** Newsletter subscription form, company info, customer care links, social media links, and copyright.

### License
This project is for **learning and demonstration purposes**. Feel free to use and modify it for your own practice.
