import { NextResponse } from 'next/server'

import { EditError } from './models'

/** The answer of an edit; what cannot be used comes back as a sentence for the admin. */
export async function withEditErrors(run: () => Promise<object>): Promise<Response> {
  try {
    return NextResponse.json(await run())
  } catch (err) {
    if (err instanceof EditError) return NextResponse.json({ error: err.message }, { status: err.status })
    if (err instanceof SyntaxError) return NextResponse.json({ error: 'This request cannot be read.' }, { status: 400 })
    throw err
  }
}
