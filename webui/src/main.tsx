import "@fontsource/lato/400.css";
import "@fontsource/lato/700.css";
import "@fontsource/lato/900.css";
import "@phosphor-icons/web/regular";
import "@phosphor-icons/web/fill";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { I18nProvider } from "./i18n";
import "./style.css";

const root = document.getElementById("root");
if (root) createRoot(root).render(<I18nProvider><App /></I18nProvider>);
