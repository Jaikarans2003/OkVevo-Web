# Adding a model or a price

A new model needs its price text and nothing else: no code change and no app
update. A model is on sale when it has an open price line. No price = not shown.

Vendor prices are private. The data file and the output of the command below
never go into this repo, a pull request or a log. The example here is invented.

## 1. Write the data file

Karan pastes the vendor's name and price text. Turn it into a file outside the
repo:

```json
{
  "products": {
    "example-video": { "name": "Example Video", "type": "video", "description": "Short clips from text." }
  },
  "models": [
    {
      "product": "example-video",
      "vendor": "fal",
      "path": "example/video/text-to-video",
      "job": "text",
      "source": "the price text as Karan pasted it",
      "prices": [
        { "meter": "output_second", "when": { "resolution": "720p" }, "usd": 0.1, "per": 1 },
        { "meter": "output_second", "when": { "resolution": "1080p" }, "usd": 0.2, "per": 1 }
      ]
    }
  ]
}
```

- `job`: `text`, `picture` (a start picture), `reference`, `edit`, `extend` or
  `finish` (completes a draft).
- `meter`: `output_second`, `input_video_second`, `billed_second`,
  `output_image`, `input_image`, `request`, `output_pixel`, `input_pixel`,
  `output_frame`, `video_token` or another name with `token` in it.
- `usd` is the price **before** any vendor discount, for `per` units.
- `when` names the settings a line is for, in lower case. A setting that is not
  simply a field of the vendor's request is explained in `measure.settings`.
- Optional: `hide`, `deny`, `default`, `require`, `optional`, `max_items`,
  `properties`, `rules`, `hidden`, `send`, `measure`, `always_ask`. Their
  meaning is next to `LoadEntry` in `src/lib/media/priceLoad.ts` and `Measure`
  in `src/lib/media/usage.ts`.

A model with a second vendor is a second entry with the same `product`.

### How the vendor counts is data, never code

How a vendor counts, rounds up or sets a minimum is stored with the price, in the
data file and the price table. Never write special code for one model.

| The vendor | In the data file |
|---|---|
| bills seconds, pictures, pixels, frames or tokens | `meter` |
| bills blocks (1,000 tokens, a megapixel) | `per` on the price line |
| rounds up to whole units | `round_up: true` on the price line |
| bills at least a number of units | `min` on the price line |
| has the first units inside another price | `included` on the price line |
| measures the length in its own way (source clip, sound, longest of the two, nearest second) | `measure.seconds`, `measure.round`, `measure.min_seconds` |

If a vendor counts in a way that none of these can say, add one general setting
that every model can use, with a test.

## 2. Check it

```bash
npx tsx scripts/media-price-load.ts <file> --model <path> --ask-vendor
```

It reads the settings and limits from the vendor and writes nothing. It stops
when a setting has no price or two prices, or when a line can never be used.
Then it shows one everyday example (5 seconds at 720p, or one picture):

```
your price | vendor says now | difference | what we should charge
```

`--ask-vendor` uses the vendor's free estimate and needs that vendor's key in
the environment. It makes nothing and costs nothing.

## 3. Add it, one yes at a time

1. **Your Mac:** the same command with `--apply` and `DATABASE_URL` set to the
   local database.
2. **Staging, after Karan's yes:** `--apply --not-local` with the staging
   address (direct connection, never the shared pooler).
3. **One real job on staging, after a second yes:** the cheapest one, with a
   length that is not a whole second where possible, so rounding shows. When the
   vendor's bill is in, compare it with our cost in `media_jobs.price_lines`.
   More than 1% apart: the price or the way of measuring is wrong. A bill above
   our price also marks the model (`media_vendor_models.price_problem`) and
   sends an alert.
   No match: switch the model off in `/admin` until its price line is repaired.
4. **Production, after a third yes:** as in step 2. **A new model is shown to
   users only after one real bill matches our price.**

Changing a price is the same command. The old line is closed, never edited, and
a job that is running keeps the price it started with. To take a model off sale,
close its open lines by setting `valid_to`.
