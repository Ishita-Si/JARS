import type { LanguageId } from "@/lib/trace/types";

export interface Example {
  name: string;
  topic: "Recursion" | "Sorting" | "Searching" | "Linked List" | "Tree" | "Graph" | "Hash Map" | "Stack / Queue" | "Heap" | "DP" | "Pointers & Memory" | "Strings" | "Classes" | "Two Pointers" | "Union-Find";
  code: string;
  stdin?: string;
}

/**
 * Starter programs. Every one of these is executed by tests/examples.test.ts,
 * so they are guaranteed to run on the real engines.
 */
export const EXAMPLES: Record<LanguageId, Example[]> = {
  javascript: [
    {
      name: "Recursive Fibonacci",
      topic: "Recursion",
      code: `function fib(n) {
  if (n <= 1) return n;
  return fib(n - 1) + fib(n - 2);
}

let result = fib(5);
console.log("fib(5) =", result);`,
    },
    {
      name: "Bubble Sort",
      topic: "Sorting",
      code: `function bubbleSort(arr) {
  const n = arr.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n - i - 1; j++) {
      if (arr[j] > arr[j + 1]) {
        [arr[j], arr[j + 1]] = [arr[j + 1], arr[j]];
      }
    }
  }
  return arr;
}

const sorted = bubbleSort([5, 2, 8, 1, 9, 3]);
console.log("sorted:", sorted);`,
    },
    {
      name: "Two Sum (Map)",
      topic: "Hash Map",
      code: `function twoSum(nums, target) {
  const seen = new Map();
  for (let i = 0; i < nums.length; i++) {
    const complement = target - nums[i];
    if (seen.has(complement)) {
      return [seen.get(complement), i];
    }
    seen.set(nums[i], i);
  }
  return [];
}

console.log(twoSum([2, 7, 11, 15], 9));`,
    },
    {
      name: "Linked List class",
      topic: "Linked List",
      code: `class ListNode {
  constructor(val, next = null) {
    this.val = val;
    this.next = next;
  }
}

function reverse(head) {
  let prev = null;
  let curr = head;
  while (curr !== null) {
    const next = curr.next;
    curr.next = prev;
    prev = curr;
    curr = next;
  }
  return prev;
}

let head = new ListNode(1, new ListNode(2, new ListNode(3, new ListNode(4))));
head = reverse(head);
console.log(head.val, head.next.val);`,
    },
    {
      name: "BST Insert",
      topic: "Tree",
      code: `class TreeNode {
  constructor(value) {
    this.value = value;
    this.left = null;
    this.right = null;
  }
}

function insert(root, value) {
  if (root === null) return new TreeNode(value);
  if (value < root.value) root.left = insert(root.left, value);
  else root.right = insert(root.right, value);
  return root;
}

let root = null;
for (const v of [5, 3, 8, 1, 4, 9]) {
  root = insert(root, v);
}
console.log("root:", root.value);`,
    },
    {
      name: "Graph BFS",
      topic: "Graph",
      code: `function bfs(graph, start) {
  const visited = new Set([start]);
  const queue = [start];
  const order = [];
  while (queue.length > 0) {
    const node = queue.shift();
    order.push(node);
    for (const next of graph[node]) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return order;
}

const graph = { A: ["B", "C"], B: ["A", "D"], C: ["A", "D"], D: ["B", "C"] };
console.log("bfs:", bfs(graph, "A"));`,
    },
    {
      name: "Unique Paths (DP)",
      topic: "DP",
      code: `function uniquePaths(m, n) {
  const dp = Array.from({ length: m }, () => new Array(n).fill(0));
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < n; j++) {
      if (i === 0 || j === 0) dp[i][j] = 1;
      else dp[i][j] = dp[i - 1][j] + dp[i][j - 1];
    }
  }
  return dp[m - 1][n - 1];
}

console.log("paths:", uniquePaths(3, 4));`,
    },
    {
      name: "Balanced Brackets (Stack)",
      topic: "Stack / Queue",
      code: `function isBalanced(s) {
  const stack = [];
  const pairs = { ")": "(", "]": "[", "}": "{" };
  for (const ch of s) {
    if ("([{".includes(ch)) stack.push(ch);
    else if (ch in pairs) {
      if (stack.length === 0 || stack.pop() !== pairs[ch]) return false;
    }
  }
  return stack.length === 0;
}

console.log(isBalanced("{[()()]}"), isBalanced("(]"));`,
    },
  ],

  python: [
    {
      name: "Recursive Fibonacci",
      topic: "Recursion",
      code: `def fib(n):
    if n <= 1:
        return n
    return fib(n - 1) + fib(n - 2)

result = fib(5)
print("fib(5) =", result)
`,
    },
    {
      name: "Binary Search",
      topic: "Searching",
      code: `def binary_search(arr, target):
    lo, hi = 0, len(arr) - 1
    while lo <= hi:
        mid = (lo + hi) // 2
        if arr[mid] == target:
            return mid
        elif arr[mid] < target:
            lo = mid + 1
        else:
            hi = mid - 1
    return -1

nums = [1, 3, 5, 7, 9, 11, 13]
print(binary_search(nums, 11))
`,
    },
    {
      name: "Insertion Sort",
      topic: "Sorting",
      code: `def insertion_sort(a):
    for i in range(1, len(a)):
        key = a[i]
        j = i - 1
        while j >= 0 and a[j] > key:
            a[j + 1] = a[j]
            j -= 1
        a[j + 1] = key
    return a

print(insertion_sort([7, 3, 5, 1, 4]))
`,
    },
    {
      name: "Linked List",
      topic: "Linked List",
      code: `class Node:
    def __init__(self, val):
        self.val = val
        self.next = None

class LinkedList:
    def __init__(self):
        self.head = None

    def append(self, val):
        node = Node(val)
        if self.head is None:
            self.head = node
            return
        cur = self.head
        while cur.next:
            cur = cur.next
        cur.next = node

ll = LinkedList()
for v in [1, 2, 3, 4]:
    ll.append(v)
print("built")
`,
    },
    {
      name: "BFS on a Graph",
      topic: "Graph",
      code: `from collections import deque

graph = {0: [1, 2], 1: [0, 3], 2: [0, 3, 4], 3: [1, 2], 4: [2]}

def bfs(start):
    visited = {start}
    queue = deque([start])
    order = []
    while queue:
        node = queue.popleft()
        order.append(node)
        for nxt in graph[node]:
            if nxt not in visited:
                visited.add(nxt)
                queue.append(nxt)
    return order

print(bfs(0))
`,
    },
    {
      name: "Min-Heap (heapq)",
      topic: "Heap",
      code: `import heapq

heap = []
for x in [5, 3, 8, 1, 9, 2]:
    heapq.heappush(heap, x)

smallest = []
for _ in range(3):
    smallest.append(heapq.heappop(heap))
print(smallest)
`,
    },
    {
      name: "Coin Change (DP)",
      topic: "DP",
      code: `def coin_change(coins, amount):
    dp = [float("inf")] * (amount + 1)
    dp[0] = 0
    for a in range(1, amount + 1):
        for c in coins:
            if c <= a:
                dp[a] = min(dp[a], dp[a - c] + 1)
    return dp[amount] if dp[amount] != float("inf") else -1

print(coin_change([1, 3, 4], 6))
`,
    },
    {
      name: "Union-Find",
      topic: "Union-Find",
      code: `parent = list(range(6))
rank = [0] * 6

def find(x):
    while parent[x] != x:
        parent[x] = parent[parent[x]]
        x = parent[x]
    return x

def union(a, b):
    ra, rb = find(a), find(b)
    if ra == rb:
        return False
    if rank[ra] < rank[rb]:
        ra, rb = rb, ra
    parent[rb] = ra
    if rank[ra] == rank[rb]:
        rank[ra] += 1
    return True

for a, b in [(0, 1), (2, 3), (1, 3), (4, 5)]:
    union(a, b)
print(find(3) == find(0), find(4) == find(0))
`,
    },
    {
      name: "Read input",
      topic: "Strings",
      stdin: "5\n3 1 4 1 5\n",
      code: `n = int(input())
nums = list(map(int, input().split()))
total = 0
for x in nums:
    total += x
print("sum:", total, "max:", max(nums))
`,
    },
  ],

  c: [
    {
      name: "Linked List (malloc/free)",
      topic: "Pointers & Memory",
      code: `#include <stdio.h>
#include <stdlib.h>

struct Node {
    int val;
    struct Node* next;
};

struct Node* push(struct Node* head, int val) {
    struct Node* n = (struct Node*)malloc(sizeof(struct Node));
    n->val = val;
    n->next = head;
    return n;
}

int main() {
    struct Node* head = NULL;
    for (int i = 1; i <= 3; i++) {
        head = push(head, i * 10);
    }
    for (struct Node* p = head; p != NULL; p = p->next) {
        printf("%d ", p->val);
    }
    printf("\\n");
    while (head != NULL) {
        struct Node* next = head->next;
        free(head);
        head = next;
    }
    return 0;
}`,
    },
    {
      name: "Bubble Sort (arrays)",
      topic: "Sorting",
      code: `#include <stdio.h>

void bubble_sort(int a[], int n) {
    for (int i = 0; i < n - 1; i++) {
        for (int j = 0; j < n - i - 1; j++) {
            if (a[j] > a[j + 1]) {
                int tmp = a[j];
                a[j] = a[j + 1];
                a[j + 1] = tmp;
            }
        }
    }
}

int main() {
    int a[] = {5, 1, 4, 2, 8};
    int n = sizeof(a) / sizeof(a[0]);
    bubble_sort(a, n);
    for (int i = 0; i < n; i++) printf("%d ", a[i]);
    printf("\\n");
    return 0;
}`,
    },
    {
      name: "Pointers: swap",
      topic: "Pointers & Memory",
      code: `#include <stdio.h>

void swap(int* a, int* b) {
    int t = *a;
    *a = *b;
    *b = t;
}

int main() {
    int x = 3, y = 7;
    int* px = &x;
    swap(px, &y);
    printf("x=%d y=%d\\n", x, y);
    return 0;
}`,
    },
    {
      name: "Reverse a string",
      topic: "Two Pointers",
      code: `#include <stdio.h>
#include <string.h>

void reverse(char s[]) {
    int i = 0, j = strlen(s) - 1;
    while (i < j) {
        char t = s[i];
        s[i] = s[j];
        s[j] = t;
        i++;
        j--;
    }
}

int main() {
    char word[] = "stack";
    reverse(word);
    printf("%s\\n", word);
    return 0;
}`,
    },
    {
      name: "Factorial (recursion)",
      topic: "Recursion",
      code: `#include <stdio.h>

long factorial(int n) {
    if (n <= 1) return 1;
    return n * factorial(n - 1);
}

int main() {
    printf("5! = %ld\\n", factorial(5));
    return 0;
}`,
    },
  ],

  cpp: [
    {
      name: "BFS (vector + queue)",
      topic: "Graph",
      code: `#include <bits/stdc++.h>
using namespace std;

int main() {
    int n = 5;
    vector<vector<int>> adj(n);
    vector<pair<int,int>> edges = {{0,1},{0,2},{1,3},{2,3},{3,4}};
    for (auto& e : edges) {
        adj[e.first].push_back(e.second);
        adj[e.second].push_back(e.first);
    }
    vector<int> dist(n, -1);
    queue<int> q;
    q.push(0);
    dist[0] = 0;
    while (!q.empty()) {
        int u = q.front();
        q.pop();
        for (int v : adj[u]) {
            if (dist[v] == -1) {
                dist[v] = dist[u] + 1;
                q.push(v);
            }
        }
    }
    for (int d : dist) cout << d << " ";
    cout << endl;
    return 0;
}`,
    },
    {
      name: "Dijkstra (priority_queue)",
      topic: "Heap",
      code: `#include <bits/stdc++.h>
using namespace std;

int main() {
    int n = 4;
    vector<vector<pair<int,int>>> g(n);
    g[0].push_back({1, 4});
    g[0].push_back({2, 1});
    g[2].push_back({1, 2});
    g[1].push_back({3, 1});
    g[2].push_back({3, 5});
    vector<int> dist(n, INT_MAX);
    priority_queue<pair<int,int>, vector<pair<int,int>>, greater<pair<int,int>>> pq;
    dist[0] = 0;
    pq.push({0, 0});
    while (!pq.empty()) {
        auto [d, u] = pq.top();
        pq.pop();
        if (d > dist[u]) continue;
        for (auto [v, w] : g[u]) {
            if (dist[u] + w < dist[v]) {
                dist[v] = dist[u] + w;
                pq.push({dist[v], v});
            }
        }
    }
    cout << "dist to 3 = " << dist[3] << endl;
    return 0;
}`,
    },
    {
      name: "BST with new",
      topic: "Tree",
      code: `#include <iostream>
using namespace std;

struct Node {
    int key;
    Node* left;
    Node* right;
    Node(int k) : key(k), left(nullptr), right(nullptr) {}
};

Node* insert(Node* root, int key) {
    if (root == nullptr) return new Node(key);
    if (key < root->key) root->left = insert(root->left, key);
    else root->right = insert(root->right, key);
    return root;
}

void inorder(Node* root) {
    if (!root) return;
    inorder(root->left);
    cout << root->key << " ";
    inorder(root->right);
}

int main() {
    Node* root = nullptr;
    int keys[] = {50, 30, 70, 20, 40, 60};
    for (int k : keys) root = insert(root, k);
    inorder(root);
    cout << endl;
    return 0;
}`,
    },
    {
      name: "Word frequency (map)",
      topic: "Hash Map",
      code: `#include <bits/stdc++.h>
using namespace std;

int main() {
    vector<string> words = {"to", "be", "or", "not", "to", "be"};
    map<string, int> freq;
    for (const string& w : words) {
        freq[w]++;
    }
    for (auto& [word, count] : freq) {
        cout << word << ": " << count << endl;
    }
    return 0;
}`,
    },
    {
      name: "Stack class",
      topic: "Classes",
      code: `#include <iostream>
#include <vector>
using namespace std;

class Stack {
    vector<int> items;
public:
    void push(int x) { items.push_back(x); }
    int pop() {
        int top = items.back();
        items.pop_back();
        return top;
    }
    bool empty() { return items.empty(); }
};

int main() {
    Stack s;
    for (int i = 1; i <= 3; i++) s.push(i * i);
    while (!s.empty()) cout << s.pop() << " ";
    cout << endl;
    return 0;
}`,
    },
  ],

  java: [
    {
      name: "BST insert + inorder",
      topic: "Tree",
      code: `public class Main {
    static class Node {
        int val;
        Node left, right;
        Node(int v) { val = v; }
    }

    static Node insert(Node root, int v) {
        if (root == null) return new Node(v);
        if (v < root.val) root.left = insert(root.left, v);
        else root.right = insert(root.right, v);
        return root;
    }

    static void inorder(Node n, StringBuilder out) {
        if (n == null) return;
        inorder(n.left, out);
        out.append(n.val).append(' ');
        inorder(n.right, out);
    }

    public static void main(String[] args) {
        Node root = null;
        int[] values = {8, 3, 10, 1, 6, 14};
        for (int v : values) root = insert(root, v);
        StringBuilder sb = new StringBuilder();
        inorder(root, sb);
        System.out.println(sb.toString().trim());
    }
}`,
    },
    {
      name: "Two Sum (HashMap)",
      topic: "Hash Map",
      code: `import java.util.*;

public class Main {
    static int[] twoSum(int[] nums, int target) {
        Map<Integer, Integer> seen = new HashMap<>();
        for (int i = 0; i < nums.length; i++) {
            int need = target - nums[i];
            if (seen.containsKey(need)) {
                return new int[]{seen.get(need), i};
            }
            seen.put(nums[i], i);
        }
        return new int[0];
    }

    public static void main(String[] args) {
        int[] res = twoSum(new int[]{2, 7, 11, 15}, 9);
        System.out.println(Arrays.toString(res));
    }
}`,
    },
    {
      name: "BFS (ArrayDeque)",
      topic: "Graph",
      code: `import java.util.*;

public class Main {
    public static void main(String[] args) {
        int n = 5;
        List<List<Integer>> adj = new ArrayList<>();
        for (int i = 0; i < n; i++) adj.add(new ArrayList<>());
        int[][] edges = {{0, 1}, {0, 2}, {1, 3}, {2, 4}};
        for (int[] e : edges) {
            adj.get(e[0]).add(e[1]);
            adj.get(e[1]).add(e[0]);
        }
        boolean[] visited = new boolean[n];
        Deque<Integer> queue = new ArrayDeque<>();
        queue.offer(0);
        visited[0] = true;
        while (!queue.isEmpty()) {
            int u = queue.poll();
            System.out.print(u + " ");
            for (int v : adj.get(u)) {
                if (!visited[v]) {
                    visited[v] = true;
                    queue.offer(v);
                }
            }
        }
        System.out.println();
    }
}`,
    },
    {
      name: "Balanced parentheses (Stack)",
      topic: "Stack / Queue",
      code: `import java.util.*;

public class Main {
    static boolean balanced(String s) {
        Stack<Character> stack = new Stack<>();
        for (char c : s.toCharArray()) {
            if (c == '(' || c == '[') {
                stack.push(c);
            } else {
                if (stack.isEmpty()) return false;
                char open = stack.pop();
                if ((c == ')' && open != '(') || (c == ']' && open != '[')) return false;
            }
        }
        return stack.isEmpty();
    }

    public static void main(String[] args) {
        System.out.println(balanced("([()])") + " " + balanced("(]"));
    }
}`,
    },
    {
      name: "Fibonacci memo (DP)",
      topic: "DP",
      code: `public class Main {
    static long[] memo = new long[20];

    static long fib(int n) {
        if (n <= 1) return n;
        if (memo[n] != 0) return memo[n];
        memo[n] = fib(n - 1) + fib(n - 2);
        return memo[n];
    }

    public static void main(String[] args) {
        System.out.println("fib(10) = " + fib(10));
    }
}`,
    },
  ],
};
