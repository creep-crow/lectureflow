export function GET() {
  return Response.json(
    { application: "lectureflow", version: "1.3.0" },
    { headers: { "Cache-Control": "no-store" } },
  );
}
