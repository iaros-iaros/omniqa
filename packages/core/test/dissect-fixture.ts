import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A repo with a TypeScript app (express, react-router, Next pages and app routes, Prisma, SQL migrations) and a PHP api (league/route with group prefixes, Phinx, feature classes). */
export const FIXTURE: Record<string, string> = {
  "package.json": JSON.stringify({ name: "shop-web", dependencies: { next: "15", express: "4", "@prisma/client": "6", stripe: "17", "@segment/analytics-node": "2", nodemailer: "6", passport: "0.7", ioredis: "5" }, devDependencies: { "@playwright/test": "1.64.1", vitest: "3" } }, null, 2),
  "src/api/client.ts": ["const base = process.env.API_BASE;", "export const signUp = () => fetch(`${base}/api/v1/auth/signup`, { method: \"POST\" });", "export const feed = (id: string) => fetch(`${base}/api/v1/feed/item/${id}`);", ""].join("\n"),
  "api/di/container.php": "<?php\n$di->get('mailer');\n$di->get('db');\n",
  "api/modules/UserFeature/Models/UserFeature.php": "<?php\n/**\n * @type string\n * @param type for\n */\nclass UserFeature extends Model {}\n",
  "api/app/components/Amplitude/Client.php": "<?php\nclass Client {}\n",
  "tests/api/Payouts/PayoutCest.php": "<?php\nclass PayoutCest {}\n",
  "src/server/routes.ts": ['import { Router } from "express";', 'import { listItems, buyItem, removeItem } from "./items.controller";', "const router = Router();", 'app.get("/api/items", listItems);', 'router.post("/api/items/:id/buy", requireAuth, buyItem);', 'app.use("/api/admin", adminRouter);', 'fastify.route({ method: "DELETE", url: "/api/items/:id", handler: removeItem });', "export default router;", ""].join("\n"),
  "src/server/items.controller.ts": ['import { Item, Order } from "../db";', "export const listItems = () => Item.findMany();", "export const buyItem = () => Order.create();", "export const removeItem = () => Item.delete();", ""].join("\n"),
  "src/app/routes.tsx": ['import { ItemPage } from "./ItemPage";', "export const routes = [", '  { path: "/items/:id", element: <ItemPage /> },', '  { path: ["/checkout", "/checkout/:step"], component: Checkout },', "];", 'export const App = () => <Route path="/account" component={Account} />;', 'const paths = ["/", "/login"];', ""].join("\n"),
  "pages/api/health.ts": "export default function handler(req, res) { res.end('ok'); }\n",
  "pages/blog/[slug].tsx": "export default function Post() { return null; }\n",
  "pages/_app.tsx": "export default function App() { return null; }\n",
  "app/(shop)/cart/page.tsx": "export default function Cart() { return null; }\n",
  "app/api/orders/route.ts": "export async function GET() {}\nexport const POST = async () => {};\n",
  "prisma/schema.prisma": "model Item {\n  id Int @id\n}\nmodel Order {\n  id Int @id\n}\n",
  "src/db/migrations/001_init.sql": "CREATE TABLE IF NOT EXISTS carts (\n  id serial\n);\n",
  "src/auth/session.ts": ['import passport from "passport";', 'passport.authenticate("jwt");', "const secret = process.env.JWT_SECRET;", "const key = process.env.STRIPE_KEY;", ""].join("\n"),
  "src/flags.ts": ['export const checkout = isFeatureEnabled("new-checkout");', 'export const dark = useFeatureFlag("dark_mode");', ""].join("\n"),
  ".env.example": "JWT_SECRET=should-not-appear\nSTRIPE_KEY=\nDATABASE_URL=\n",
  ".env": "JWT_SECRET=real-secret-never-read\n",
  ".github/workflows/ci.yml": "name: CI\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n  e2e:\n    runs-on: ubuntu-latest\n",
  Dockerfile: "FROM node:24\nRUN npm ci\n",
  "docker-compose.yml": "services:\n  web:\n    build: .\n  db:\n    image: postgres:16\n  redis:\n    image: redis:7\n",
  "tests/shop.spec.ts": "test('shop', () => {});\n",
  "src/items.test.ts": "test('items', () => {});\n",
  "playwright.config.ts": 'export default { use: { testIdAttribute: "data-testid" } };\n',
  "api/composer.json": JSON.stringify({ name: "shop/api", require: { "league/route": "^5.1", "robmorgan/phinx": "^0.16", "stripe/stripe-php": "^16", "sentry/sentry": "^4" }, "require-dev": { "codeception/codeception": "^5" } }, null, 2),
  "api/di/constants.php": "<?php\ndefine('API_V1_PREFIX', '/v1');\n",
  "api/di/router.php": "<?php\n$router->group('/api' . API_V1_PREFIX . '/users', [new UserRoute(), 'register']);\n$router->group('/api/auth', [new AuthRoute(), 'register']);\n",
  "api/routes/UserRoute.php": ["<?php", "class UserRoute", "{", "    public static function register(RouteGroup $router): void", "    {", "        $router", "            ->get('/{userId:number}/photos', [PhotosController::class, 'listAction'])", "            ->middleware(new AccessMiddleware(new CurrentUserAuth()));", "        $router->post('/{userId:number}/photos', [PhotosController::class, 'addAction']);", "    }", "}", ""].join("\n"),
  "api/routes/AuthRoute.php": ["<?php", "class AuthRoute {", "  public static function register($router): void {", "    $router->post('/login', [AuthController::class, 'loginAction']);", "  }", "}", ""].join("\n"),
  "api/controllers/PhotosController.php": "<?php\nclass PhotosController {\n  public function listAction() { return Photo::all(); }\n  public function addAction() { return Album::first(); }\n}\n",
  "api/modules/Users/Models/Photo.php": "<?php\nnamespace App\\Models;\n\nclass Photo extends Model\n{\n}\n",
  "api/modules/Users/Models/Album.php": "<?php\nnamespace App\\Models;\n\nclass Album extends Model\n{\n}\n",
  "api/migrations/20241025_init.php": "<?php\nfinal class Init extends BaseMigration\n{\n    public function change(): void\n    {\n        $this->table('albums')->create();\n    }\n}\n",
  "api/components/Feature/Features/LoyaltyFeature.php": "<?php\nclass LoyaltyFeature implements FeatureInterface {}\n",
  "api/tests/api/PhotosCest.php": "<?php\nclass PhotosCest {}\n",
  "api/codeception.yml": "namespace: Tests\n",
  ".gitlab-ci.yml": "stages:\n  - build\n  - test\n  - deploy\nbuild_api:\n  stage: build\n  script: make\ntest_api:\n  stage: test\n  script: make test\n",
  "helm/api/Chart.yaml": "name: api\nversion: 1.0.0\n",
  "api/.env.sample": "DB_HOST=\n",
};

export async function fixtureRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-dissect-"));
  for (const [rel, content] of Object.entries(FIXTURE)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content);
  }
  return dir;
}
