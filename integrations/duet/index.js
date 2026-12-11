import { registerRoute } from "DuetWebControl";
import SpoolPicker from "./SpoolPicker.vue";

registerRoute(SpoolPicker, {
  Plugins: {
    SpoolmanNG: {
      icon: "mdi-printer-3d",
      caption: "Spoolman NG",
      translated: true,
      path: "/Plugins/SpoolmanNG",
    },
  },
});
