#!/usr/bin/env node
/**
 * Generates every RAE logo file from one letter geometry and the colours in the console tokens.
 * `--check` compares instead of writing, and also refuses diagram colours outside the tokens.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "./repository-files.js";

const tokensFile = "apps/operator/static/css/tokens.css";
const consoleFile = "apps/operator/static/index.html";
const diagramDirectory = "docs/assets/diagrams";

/** Letters on a 14-unit cap height. The square is the checkpoint: it replaces the A's crossbar. */
export const letterR =
  "M0 0h7.2a4.45 4.45 0 0 1 2 8.4L12.2 14H8.4L5.8 8.9H3.3V14H0zm3.3 2.9V6h3.6a1.55 1.55 0 0 0 0-3.1z";
export const letterA = "M12.9 14 18.5 0h4.8l5.6 14h-3.6L20.9 3l-4.4 11zM18.9 10h4v4h-4z";
export const letterE = "M30.6 0h9.6v2.9h-6.3v2.6h5.6v2.9h-5.6v2.7h6.5V14h-9.8z";
/** The A alone, centred on a 16-unit pixel grid so the square stays sharp at 16 px. */
export const iconPath = "M0 15 5.6 1h4.8L16 15h-3.6L8 4 3.6 15zM6 11h4v4H6z";
/** "Reliable / Agentic / Engineering" as outlines of Atkinson Hyperlegible Next, weight 600. */
const words =
  "M0 4V0H1.67Q2.1 0 2.43 .13Q2.77 .25 2.97 .52Q3.17 .79 3.17 1.22Q3.17 1.72 2.89 2Q2.6 2.28 2.15 2.37L3.33 4H2.41L1.3 2.43H.78V4ZM.78 1.77H1.65Q1.85 1.77 2.02 1.71Q2.18 1.66 2.27 1.54Q2.36 1.42 2.36 1.22Q2.36 1.01 2.27 .89Q2.18 .77 2.02 .72Q1.85 .66 1.65 .66H.78ZM5.17 4.07Q4.7 4.07 4.35 3.88Q4 3.68 3.81 3.33Q3.62 2.97 3.62 2.51Q3.62 2.03 3.83 1.69Q4.03 1.34 4.38 1.15Q4.73 .96 5.15 .96Q5.51 .96 5.79 1.1Q6.07 1.23 6.26 1.47Q6.46 1.71 6.55 2.03Q6.64 2.35 6.61 2.71H4.35Q4.38 2.93 4.46 3.08Q4.55 3.22 4.66 3.31Q4.78 3.4 4.91 3.44Q5.04 3.48 5.16 3.48Q5.39 3.48 5.55 3.41Q5.71 3.34 5.8 3.23L6.42 3.44Q6.22 3.74 5.89 3.91Q5.56 4.07 5.17 4.07ZM4.35 2.22H5.9Q5.89 2.03 5.8 1.87Q5.7 1.71 5.54 1.62Q5.38 1.53 5.16 1.53Q4.98 1.53 4.81 1.6Q4.64 1.66 4.52 1.81Q4.4 1.96 4.35 2.22ZM7.97 4Q7.64 4 7.45 3.94Q7.26 3.88 7.18 3.71Q7.1 3.54 7.1 3.22V-.24H7.83V3.06Q7.83 3.26 7.91 3.32Q7.98 3.39 8.2 3.39H8.44V4ZM9.15 4V1.59H8.69V1.03H9.89V4ZM9.47 .51Q9.28 .51 9.14 .37Q9.01 .23 9.01 .04Q9.01 -.15 9.14 -.29Q9.28 -.42 9.47 -.42Q9.67 -.42 9.8 -.29Q9.94 -.15 9.94 .04Q9.94 .23 9.8 .37Q9.67 .51 9.47 .51ZM11.45 4.07Q11.17 4.07 10.94 3.97Q10.7 3.86 10.56 3.67Q10.42 3.48 10.42 3.21Q10.42 2.86 10.67 2.64Q10.92 2.43 11.37 2.31Q11.83 2.19 12.44 2.14V2.06Q12.44 1.78 12.29 1.63Q12.14 1.48 11.85 1.48Q11.62 1.48 11.47 1.59Q11.31 1.69 11.26 1.88L10.62 1.67Q10.75 1.35 11.08 1.16Q11.41 .96 11.86 .96Q12.5 .96 12.82 1.25Q13.14 1.54 13.14 2.19V2.86Q13.14 3.07 13.15 3.28Q13.17 3.5 13.19 3.68Q13.22 3.86 13.24 4H12.57L12.45 3.62Q12.3 3.85 12.05 3.96Q11.8 4.07 11.45 4.07ZM11.69 3.55Q11.9 3.55 12.07 3.48Q12.24 3.41 12.34 3.24Q12.44 3.07 12.44 2.78V2.62Q11.85 2.67 11.52 2.79Q11.19 2.91 11.19 3.17Q11.19 3.34 11.33 3.44Q11.47 3.55 11.69 3.55ZM15.55 4.07Q15.36 4.07 15.18 4.02Q15.01 3.96 14.86 3.85Q14.71 3.74 14.62 3.58L14.5 4H13.89V-.24H14.62V1.46Q14.71 1.3 14.86 1.19Q15.01 1.08 15.18 1.02Q15.36 .96 15.55 .96Q15.92 .96 16.21 1.15Q16.5 1.33 16.67 1.67Q16.85 2.02 16.85 2.51Q16.85 2.99 16.67 3.35Q16.5 3.7 16.21 3.88Q15.92 4.07 15.55 4.07ZM15.33 3.49Q15.65 3.49 15.86 3.23Q16.07 2.97 16.07 2.51Q16.07 2.04 15.86 1.8Q15.65 1.55 15.33 1.55Q15.01 1.55 14.8 1.79Q14.59 2.03 14.59 2.52Q14.59 2.84 14.69 3.06Q14.78 3.27 14.95 3.38Q15.12 3.49 15.33 3.49ZM18.25 4Q17.92 4 17.73 3.94Q17.54 3.88 17.46 3.71Q17.38 3.54 17.38 3.22V-.24H18.11V3.06Q18.11 3.26 18.19 3.32Q18.26 3.39 18.48 3.39H18.72V4ZM20.58 4.07Q20.11 4.07 19.76 3.88Q19.41 3.68 19.22 3.33Q19.03 2.97 19.03 2.51Q19.03 2.03 19.23 1.69Q19.44 1.34 19.79 1.15Q20.13 .96 20.55 .96Q20.91 .96 21.2 1.1Q21.48 1.23 21.67 1.47Q21.86 1.71 21.95 2.03Q22.04 2.35 22.01 2.71H19.76Q19.79 2.93 19.87 3.08Q19.95 3.22 20.07 3.31Q20.18 3.4 20.31 3.44Q20.44 3.48 20.57 3.48Q20.79 3.48 20.95 3.41Q21.12 3.34 21.21 3.23L21.83 3.44Q21.62 3.74 21.3 3.91Q20.97 4.07 20.58 4.07ZM19.76 2.22H21.31Q21.3 2.03 21.2 1.87Q21.11 1.71 20.95 1.62Q20.78 1.53 20.57 1.53Q20.39 1.53 20.22 1.6Q20.04 1.66 19.92 1.81Q19.8 1.96 19.76 2.22ZM0 9 1.51 5H2.37L3.88 9H3.04L2.77 8.22H1.11L.84 9ZM1.33 7.57H2.55L1.94 5.81ZM5.64 10.19Q5.39 10.19 5.15 10.12Q4.9 10.06 4.7 9.91Q4.49 9.75 4.38 9.5L5.01 9.26Q5.08 9.42 5.25 9.51Q5.41 9.61 5.66 9.61Q5.84 9.61 5.99 9.55Q6.14 9.49 6.23 9.34Q6.32 9.19 6.32 8.95V8.43Q6.16 8.67 5.92 8.79Q5.68 8.92 5.38 8.92Q5.06 8.92 4.76 8.74Q4.47 8.57 4.29 8.24Q4.11 7.92 4.11 7.46Q4.11 6.95 4.29 6.62Q4.47 6.29 4.76 6.13Q5.05 5.96 5.36 5.96Q5.68 5.96 5.92 6.09Q6.17 6.22 6.32 6.46L6.45 6.03H7.05V8.85Q7.05 9.31 6.88 9.61Q6.7 9.9 6.38 10.05Q6.06 10.19 5.64 10.19ZM5.62 8.33Q5.82 8.33 5.98 8.25Q6.15 8.16 6.25 7.97Q6.35 7.77 6.35 7.44Q6.35 7.11 6.25 6.92Q6.15 6.72 5.98 6.63Q5.82 6.55 5.62 6.55Q5.31 6.55 5.09 6.77Q4.88 6.99 4.88 7.43Q4.88 7.87 5.09 8.1Q5.31 8.33 5.62 8.33ZM9.15 9.07Q8.67 9.07 8.33 8.88Q7.98 8.68 7.79 8.33Q7.6 7.97 7.6 7.51Q7.6 7.03 7.8 6.69Q8.01 6.34 8.36 6.15Q8.7 5.96 9.12 5.96Q9.48 5.96 9.77 6.1Q10.05 6.23 10.24 6.47Q10.43 6.71 10.52 7.03Q10.61 7.35 10.58 7.71H8.33Q8.36 7.93 8.44 8.08Q8.52 8.22 8.64 8.31Q8.75 8.4 8.88 8.44Q9.01 8.48 9.14 8.48Q9.36 8.48 9.52 8.41Q9.68 8.34 9.78 8.23L10.4 8.44Q10.19 8.74 9.87 8.91Q9.54 9.07 9.15 9.07ZM8.33 7.22H9.88Q9.87 7.03 9.77 6.87Q9.68 6.71 9.51 6.62Q9.35 6.53 9.14 6.53Q8.96 6.53 8.78 6.6Q8.61 6.66 8.49 6.81Q8.37 6.96 8.33 7.22ZM11.1 9V6.03H11.71L11.83 6.45Q11.9 6.32 12.03 6.21Q12.16 6.1 12.34 6.03Q12.53 5.96 12.76 5.96Q13.14 5.96 13.35 6.11Q13.57 6.25 13.66 6.52Q13.76 6.79 13.76 7.16V9H13.02V7.35Q13.02 7.14 12.99 6.95Q12.96 6.77 12.85 6.66Q12.73 6.55 12.48 6.55Q12.16 6.55 12 6.77Q11.83 7 11.83 7.44V9ZM15.56 9Q15.23 9 15.04 8.94Q14.85 8.88 14.77 8.71Q14.7 8.53 14.7 8.2V6.6H14.2V6.03H14.7V5.29H15.43V6.03H16.06V6.6H15.43V8.03Q15.43 8.26 15.5 8.32Q15.57 8.39 15.78 8.39H16.06V9ZM16.86 9V6.59H16.4V6.03H17.6V9ZM17.18 5.51Q16.99 5.51 16.86 5.37Q16.72 5.23 16.72 5.04Q16.72 4.85 16.86 4.71Q16.99 4.58 17.18 4.58Q17.38 4.58 17.51 4.71Q17.65 4.85 17.65 5.04Q17.65 5.23 17.51 5.37Q17.38 5.51 17.18 5.51ZM19.63 9.07Q19.16 9.07 18.84 8.87Q18.51 8.67 18.34 8.32Q18.16 7.97 18.16 7.51Q18.16 7.05 18.35 6.7Q18.53 6.35 18.87 6.16Q19.21 5.96 19.65 5.96Q19.91 5.96 20.15 6.04Q20.39 6.12 20.58 6.29Q20.77 6.45 20.89 6.69L20.26 6.92Q20.18 6.74 20.02 6.64Q19.86 6.55 19.66 6.55Q19.48 6.55 19.31 6.65Q19.13 6.75 19.03 6.96Q18.93 7.17 18.93 7.51Q18.93 7.86 19.03 8.07Q19.14 8.28 19.31 8.38Q19.48 8.48 19.66 8.48Q19.88 8.48 20.03 8.39Q20.19 8.3 20.27 8.15L20.89 8.38Q20.76 8.61 20.56 8.77Q20.35 8.92 20.11 9Q19.88 9.07 19.63 9.07ZM0 14V10H2.89V10.68H.78V11.6H2.2V12.28H.78V13.32H2.92V14ZM3.5 14V11.03H4.11L4.23 11.45Q4.3 11.32 4.43 11.21Q4.56 11.1 4.74 11.03Q4.93 10.96 5.17 10.96Q5.54 10.96 5.76 11.11Q5.97 11.25 6.07 11.52Q6.16 11.79 6.16 12.16V14H5.43V12.35Q5.43 12.14 5.39 11.95Q5.36 11.77 5.25 11.66Q5.13 11.55 4.88 11.55Q4.56 11.55 4.4 11.77Q4.23 12 4.23 12.44V14ZM8.23 15.19Q7.99 15.19 7.74 15.12Q7.49 15.06 7.29 14.91Q7.09 14.75 6.98 14.5L7.6 14.26Q7.68 14.42 7.84 14.51Q8.01 14.61 8.26 14.61Q8.43 14.61 8.58 14.55Q8.73 14.49 8.83 14.34Q8.92 14.19 8.92 13.95V13.43Q8.75 13.67 8.51 13.79Q8.27 13.92 7.97 13.92Q7.65 13.92 7.36 13.74Q7.07 13.57 6.89 13.24Q6.7 12.92 6.7 12.46Q6.7 11.95 6.89 11.62Q7.07 11.29 7.35 11.13Q7.64 10.96 7.96 10.96Q8.27 10.96 8.52 11.09Q8.76 11.22 8.92 11.46L9.04 11.03H9.65V13.85Q9.65 14.31 9.47 14.61Q9.29 14.9 8.97 15.05Q8.65 15.19 8.23 15.19ZM8.21 13.33Q8.41 13.33 8.58 13.25Q8.74 13.16 8.84 12.97Q8.95 12.77 8.95 12.44Q8.95 12.11 8.84 11.92Q8.74 11.72 8.58 11.63Q8.41 11.55 8.21 11.55Q7.9 11.55 7.69 11.77Q7.47 11.99 7.47 12.43Q7.47 12.87 7.69 13.1Q7.9 13.33 8.21 13.33ZM10.59 14V11.59H10.13V11.03H11.33V14ZM10.91 10.51Q10.72 10.51 10.59 10.37Q10.45 10.23 10.45 10.04Q10.45 9.85 10.59 9.71Q10.72 9.58 10.91 9.58Q11.11 9.58 11.25 9.71Q11.38 9.85 11.38 10.04Q11.38 10.23 11.25 10.37Q11.11 10.51 10.91 10.51ZM12.07 14V11.03H12.68L12.81 11.45Q12.88 11.32 13.01 11.21Q13.14 11.1 13.32 11.03Q13.5 10.96 13.74 10.96Q14.11 10.96 14.33 11.11Q14.55 11.25 14.64 11.52Q14.73 11.79 14.73 12.16V14H14V12.35Q14 12.14 13.97 11.95Q13.94 11.77 13.82 11.66Q13.71 11.55 13.46 11.55Q13.14 11.55 12.97 11.77Q12.81 12 12.81 12.44V14ZM16.83 14.07Q16.36 14.07 16.01 13.88Q15.66 13.68 15.47 13.33Q15.28 12.97 15.28 12.51Q15.28 12.03 15.49 11.69Q15.69 11.34 16.04 11.15Q16.39 10.96 16.81 10.96Q17.17 10.96 17.45 11.1Q17.73 11.23 17.92 11.47Q18.12 11.71 18.2 12.03Q18.29 12.35 18.27 12.71H16.01Q16.04 12.93 16.12 13.08Q16.21 13.22 16.32 13.31Q16.43 13.4 16.56 13.44Q16.7 13.48 16.82 13.48Q17.05 13.48 17.21 13.41Q17.37 13.34 17.46 13.23L18.08 13.44Q17.88 13.74 17.55 13.91Q17.22 14.07 16.83 14.07ZM16.01 12.22H17.56Q17.55 12.03 17.46 11.87Q17.36 11.71 17.2 11.62Q17.04 11.53 16.82 11.53Q16.64 11.53 16.47 11.6Q16.3 11.66 16.18 11.81Q16.06 11.96 16.01 12.22ZM20.15 14.07Q19.68 14.07 19.33 13.88Q18.98 13.68 18.79 13.33Q18.6 12.97 18.6 12.51Q18.6 12.03 18.81 11.69Q19.02 11.34 19.36 11.15Q19.71 10.96 20.13 10.96Q20.49 10.96 20.77 11.1Q21.06 11.23 21.25 11.47Q21.44 11.71 21.53 12.03Q21.62 12.35 21.59 12.71H19.33Q19.36 12.93 19.45 13.08Q19.53 13.22 19.64 13.31Q19.76 13.4 19.89 13.44Q20.02 13.48 20.14 13.48Q20.37 13.48 20.53 13.41Q20.69 13.34 20.78 13.23L21.4 13.44Q21.2 13.74 20.87 13.91Q20.54 14.07 20.15 14.07ZM19.33 12.22H20.88Q20.87 12.03 20.78 11.87Q20.68 11.71 20.52 11.62Q20.36 11.53 20.14 11.53Q19.96 11.53 19.79 11.6Q19.62 11.66 19.5 11.81Q19.38 11.96 19.33 12.22ZM22.1 14V11.03H22.67L22.83 11.58Q22.93 11.36 23.07 11.23Q23.22 11.09 23.41 11.02Q23.6 10.96 23.83 10.96V11.7Q23.48 11.68 23.26 11.77Q23.04 11.86 22.94 12.07Q22.84 12.28 22.84 12.6V14ZM24.53 14V11.59H24.07V11.03H25.27V14ZM24.85 10.51Q24.66 10.51 24.53 10.37Q24.39 10.23 24.39 10.04Q24.39 9.85 24.53 9.71Q24.66 9.58 24.85 9.58Q25.05 9.58 25.19 9.71Q25.32 9.85 25.32 10.04Q25.32 10.23 25.19 10.37Q25.05 10.51 24.85 10.51ZM26.01 14V11.03H26.62L26.75 11.45Q26.82 11.32 26.95 11.21Q27.08 11.1 27.26 11.03Q27.44 10.96 27.68 10.96Q28.05 10.96 28.27 11.11Q28.49 11.25 28.58 11.52Q28.67 11.79 28.67 12.16V14H27.94V12.35Q27.94 12.14 27.91 11.95Q27.88 11.77 27.76 11.66Q27.65 11.55 27.4 11.55Q27.08 11.55 26.91 11.77Q26.75 12 26.75 12.44V14ZM30.74 15.19Q30.5 15.19 30.25 15.12Q30.01 15.06 29.8 14.91Q29.6 14.75 29.49 14.5L30.12 14.26Q30.19 14.42 30.36 14.51Q30.52 14.61 30.77 14.61Q30.95 14.61 31.1 14.55Q31.25 14.49 31.34 14.34Q31.43 14.19 31.43 13.95V13.43Q31.26 13.67 31.02 13.79Q30.79 13.92 30.49 13.92Q30.16 13.92 29.87 13.74Q29.58 13.57 29.4 13.24Q29.22 12.92 29.22 12.46Q29.22 11.95 29.4 11.62Q29.58 11.29 29.87 11.13Q30.16 10.96 30.47 10.96Q30.79 10.96 31.03 11.09Q31.28 11.22 31.43 11.46L31.56 11.03H32.16V13.85Q32.16 14.31 31.98 14.61Q31.81 14.9 31.49 15.05Q31.17 15.19 30.74 15.19ZM30.73 13.33Q30.93 13.33 31.09 13.25Q31.26 13.16 31.36 12.97Q31.46 12.77 31.46 12.44Q31.46 12.11 31.36 11.92Q31.26 11.72 31.09 11.63Q30.93 11.55 30.73 11.55Q30.42 11.55 30.2 11.77Q29.99 11.99 29.99 12.43Q29.99 12.87 30.2 13.1Q30.42 13.33 30.73 13.33Z";

const wordmark = `${letterR}${letterA}${letterE}`;

/** Reads `--name: light-dark(#light, #dark)` and `--name: #value` from the token stylesheet. */
export function readTokens(css: string): Map<string, { light: string; dark: string }> {
  const tokens = new Map<string, { light: string; dark: string }>();
  const hex = "(#[0-9a-fA-F]{6})";
  const pattern = new RegExp(`--([\\w-]+):\\s*(?:light-dark\\(${hex},\\s*${hex}\\)|${hex})`, "g");
  for (const [, name, light, dark, single] of css.matchAll(pattern)) {
    const value = { light: (light ?? single).toLowerCase(), dark: (dark ?? single).toLowerCase() };
    tokens.set(name, value);
  }
  return tokens;
}

function svg(viewBox: string, size: string, title: string, body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" ${size} role="img" aria-label="${title}">${body}</svg>\n`;
}

export function brandFiles(css: string): Map<string, string> {
  const tokens = readTokens(css);
  const colour = (name: string): { light: string; dark: string } => {
    const value = tokens.get(name);
    if (!value) throw new Error(`${tokensFile} does not define --${name}`);
    return value;
  };
  const ink = colour("ink");
  const hold = colour("hold").light;
  const onHold = colour("on-hold").light;
  const lockup = (fill: string): string =>
    svg(
      "0 -1 80 17",
      'width="480" height="102"',
      "RAE: Reliable Agentic Engineering",
      `<g fill="${fill}"><path d="${wordmark}"/><path transform="translate(46)" d="${words}"/></g>`,
    );
  const icon = (fill: string): string =>
    svg("0 0 16 16", 'width="64" height="64"', "RAE", `<path fill="${fill}" d="${iconPath}"/>`);
  return new Map([
    ["docs/assets/brand/rae-lockup-light.svg", lockup(ink.light)],
    ["docs/assets/brand/rae-lockup-dark.svg", lockup(ink.dark)],
    ["docs/assets/brand/rae-mark-light.svg", icon(ink.light)],
    ["docs/assets/brand/rae-mark-dark.svg", icon(ink.dark)],
    [
      "docs/assets/brand/rae-social-preview.svg",
      svg(
        "0 0 1280 640",
        'width="1280" height="640"',
        "RAE: Reliable Agentic Engineering",
        `<path fill="${hold}" d="M0 0h1280v640H0z"/><g fill="${onHold}" transform="translate(120 226.5) scale(13)"><path d="${wordmark}"/><path transform="translate(46)" d="${words}"/></g>`,
      ),
    ],
    // Browser tabs are light or dark independently of the page, so the icon follows the system.
    [
      "apps/operator/static/favicon.svg",
      svg(
        "0 0 16 16",
        'width="16" height="16"',
        "RAE",
        `<style>path{fill:${ink.light}}@media(prefers-color-scheme:dark){path{fill:${ink.dark}}}</style><path d="${iconPath}"/>`,
      ),
    ],
    [
      "apps/operator/static/favicon-hold.svg",
      svg(
        "-1 -1 18 18",
        'width="16" height="16"',
        "RAE, decision pending",
        `<path fill="${hold}" d="M-1-1h18v18H-1z"/><path fill="${onHold}" d="${iconPath}"/>`,
      ),
    ],
  ]);
}

/** Colours used in a diagram that the tokens do not define. */
export function foreignColours(diagram: string, css: string): string[] {
  const known = new Set([...readTokens(css).values()].flatMap(({ light, dark }) => [light, dark]));
  const used = [...diagram.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map(([value]) => value.toLowerCase());
  return [...new Set(used)].filter((value) => !known.has(value));
}

export function brandProblems(root = repositoryRoot): string[] {
  const read = (path: string): string => readFileSync(resolve(root, path), "utf8");
  const css = read(tokensFile);
  const problems: string[] = [];
  for (const [path, content] of brandFiles(css))
    if (!existsSync(resolve(root, path)) || read(path) !== content)
      problems.push(`${path} is stale; run: node scripts/dist/brand-assets.js`);
  if (![letterR, letterA, letterE].every((letter) => read(consoleFile).includes(letter)))
    problems.push(`${consoleFile} does not contain the current wordmark paths`);
  for (const name of readdirSync(resolve(root, diagramDirectory)).filter((n) => n.endsWith(".svg")))
    for (const value of foreignColours(read(`${diagramDirectory}/${name}`), css))
      problems.push(
        `${diagramDirectory}/${name} uses ${value}, which ${tokensFile} does not define`,
      );
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args[0] && args[0] !== "--check")) {
    console.error("usage: brand-assets [--check]");
    process.exitCode = 2;
  } else if (args[0] === "--check") {
    const problems = brandProblems();
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exitCode = 1;
    else console.log("Brand assets are current");
  } else {
    const files = brandFiles(readFileSync(resolve(repositoryRoot, tokensFile), "utf8"));
    for (const [path, content] of files) writeFileSync(resolve(repositoryRoot, path), content);
    console.log(`Wrote ${files.size} brand files`);
  }
}
