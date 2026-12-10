# A check another app happens to name the same is not ours.
def our_check($bot): .app.slug == ($bot | rtrimstr("[bot]"));
def our_verdict($bot):
  our_check($bot) and .status == "completed" and (.conclusion == "success" or .conclusion == "failure");
