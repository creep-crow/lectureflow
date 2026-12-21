export function GET() {
  return Response.json(
    { application: "lectureflow", version: "1.4.0" },
    { headers: { "Cache-Control": "no-store" } },
  );
}
