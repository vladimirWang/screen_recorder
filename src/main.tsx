import ReactDOM from "react-dom/client";
import App from "./App";
import { Overlay } from "./Overlay";
import "./styles.css";

const isOverlay = window.location.pathname.endsWith("overlay.html");
document.documentElement.classList.toggle("overlay-root", isOverlay);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  isOverlay ? <Overlay /> : <App />,
);
