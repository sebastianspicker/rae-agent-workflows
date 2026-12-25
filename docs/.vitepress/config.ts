/** Source-only documentation site with bounded local assets and explicit exclusions. */
import { cpSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vitepress";
import { navigation } from "./navigation.js";

export default defineConfig({
  title: "RAE",
  description: "Reliable Agentic Engineering",
  lang: "en-US",
  base: "/rae-agent-workflows/docs/",
  outDir: resolve(import.meta.dirname, "../../site"),
  srcExclude: ["agent/**", "archive/**"],
  rewrites: { "INDEX.md": "index.md" },
  head: [
    [
      "link",
      {
        rel: "icon",
        type: "image/svg+xml",
        href: "/rae-agent-workflows/docs/assets/brand/favicon.svg",
      },
    ],
  ],
  markdown: { math: true },
  themeConfig: {
    logo: {
      light: "/assets/brand/rae-mark-light.svg",
      dark: "/assets/brand/rae-mark-dark.svg",
      alt: "",
    },
    siteTitle: "RAE",
    sidebar: navigation,
    nav: [
      { text: "Start", link: "/" },
      { text: "Tutorials", link: "/tutorials/graph-engineering-with-rae" },
      { text: "Reference", link: "/reference/repo-map" },
      { text: "GitHub", link: "https://github.com/sebastianspicker/rae-agent-workflows" },
    ],
    search: { provider: "local" },
    outline: [2, 3],
    socialLinks: [
      { icon: "github", link: "https://github.com/sebastianspicker/rae-agent-workflows" },
    ],
  },
  buildEnd(site) {
    cpSync(resolve(import.meta.dirname, "../assets"), resolve(site.outDir, "assets"), {
      recursive: true,
    });
    cpSync(
      resolve(import.meta.dirname, "../../apps/operator/static/favicon.svg"),
      resolve(site.outDir, "assets/brand/favicon.svg"),
    );
  },
});
