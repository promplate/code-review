# A check another app happens to name the same is not a verdict; the slug keeps this to our own reviews.
def our_verdict:
  .status == "completed" and (.conclusion == "success" or .conclusion == "failure") and .app.slug == ($bot | rtrimstr("[bot]"));
