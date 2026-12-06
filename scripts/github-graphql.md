# GitHub GraphQL examples

Replace placeholders. Check `rateLimit.cost` and each `pageInfo`. Page each forward connection with its own `endCursor` as `after`.

## Batch reactions

Use up to 100 IDs per `nodes` alias. Filter with `content: ROCKET` or read counts with `reactionGroups { content reactors { totalCount } }`.

```graphql
query BatchReactions {
  firstBatch: nodes(ids: ["<node-id>"]) { ...ReactionPage }
  secondBatch: nodes(ids: ["<other-node-id>"]) { ...ReactionPage }
  rateLimit { cost }
}
fragment ReactionPage on Reactable {
  id
  reactions(first: 10, orderBy: { field: CREATED_AT, direction: DESC }) {
    nodes { id content createdAt user { login } }
    pageInfo { hasNextPage endCursor }
  }
}
```

## PR context

```graphql
query PullRequestContext {
  repository(owner: "OWNER", name: "REPO") {
    pullRequest(number: 123) {
      id headRefOid state isDraft
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
      comments(first: 10) { nodes { id body author { login } } pageInfo { hasNextPage endCursor } }
      reviews(first: 20) { nodes { id state body author { login } } pageInfo { hasNextPage endCursor } }
      reviewThreads(first: 10) {
        nodes {
          id isResolved isOutdated path line
          comments(first: 10) { nodes { id body author { login } } pageInfo { hasNextPage endCursor } }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
  rateLimit { cost }
}
```

## Discussion reactions

```graphql
query DiscussionReactions {
  node(id: "<issue-or-pr-node-id>") {
    ...ReactionPage
    ... on Issue {
      comments(first: 10) { nodes { ...ReactionPage } pageInfo { hasNextPage endCursor } }
    }
    ... on PullRequest {
      comments(first: 10) { nodes { ...ReactionPage } pageInfo { hasNextPage endCursor } }
      reviews(first: 20) { nodes { ...ReactionPage } pageInfo { hasNextPage endCursor } }
      reviewThreads(first: 10) {
        nodes { id comments(first: 10) { nodes { ...ReactionPage } pageInfo { hasNextPage endCursor } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
  rateLimit { cost }
}
fragment ReactionPage on Reactable {
  id
  reactions(first: 100) {
    nodes { id content createdAt user { login } }
    pageInfo { hasNextPage endCursor }
  }
}
```
