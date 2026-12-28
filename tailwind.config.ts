import type { Config } from "tailwindcss";

const config: Config = {
  darkMode: "class",
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // Neutralna, „komunikatorowa" paleta. Jeden spokojny akcent (teal), bez fioletu/neonów.
        accent: {
          DEFAULT: "#0f766e",
          fg: "#ffffff",
          hover: "#0d655e",
          soft: "#ccfbf1",
          softdark: "#134e4a",
        },
      },
      fontFamily: {
        sans: ["ui-sans-serif", "system-ui", "Segoe UI", "Roboto", "Helvetica", "Arial", "sans-serif"],
      },
    },
  },
  plugins: [],
};

export default config;
