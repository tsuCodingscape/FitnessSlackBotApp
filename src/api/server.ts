import "dotenv/config";
import { app } from "./app.js";

const port = Number(process.env.API_PORT ?? 3001);
app.listen(port, () => {
  console.log(`Team Sprint admin/API server listening on :${port}`);
});
