import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE } from "../../lib/server";
import { requestOrigin } from "../../lib/origin";

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");
  if (origin && origin !== requestOrigin(request)) {
    return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
  }
  const response = NextResponse.redirect(
    new URL("/login?loggedOut=1", requestOrigin(request)),
    303,
  );
  response.cookies.delete(SESSION_COOKIE);
  return response;
}
