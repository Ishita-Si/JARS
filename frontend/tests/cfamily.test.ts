import { describe, expect, it } from "vitest";
import { runCFamily } from "@/lib/languages/cfamily/interpreter";

const c = (code: string, stdin = "") => runCFamily(code, "c", { stdin });
const cpp = (code: string, stdin = "") => runCFamily(code, "cpp", { stdin });
const java = (code: string, stdin = "") => runCFamily(code, "java", { stdin });
const last = (t: any) => t.steps[t.steps.length - 1];
const ok = (t: any) => {
  if (t.error) throw new Error(`${t.error.kind}: ${t.error.message} (line ${t.error.line})`);
  return t;
};

describe("C", () => {
  it("runs printf, loops, integer division and recursion", () => {
    const t = ok(c(`#include <stdio.h>
int fact(int n) { if (n <= 1) return 1; return n * fact(n - 1); }
int main() {
  int a = 7, b = 2;
  double d = 7 / 2;
  printf("%d %d %.2f %d\\n", a / b, a % b, d, fact(5));
  printf("[%5d|%-4s|%c|%x]\\n", 42, "ab", 'z', 255);
  return 0;
}`));
    expect(t.output).toEqual(["3 1 3.00 120", "[   42|ab  |z|ff]"]);
    const factCalls = t.steps.filter((s: any) => s.type === "call" && s.callStack[s.callStack.length - 1] === "fact");
    expect(factCalls.map((s: any) => s.args[0])).toEqual([5, 4, 3, 2, 1]);
  });

  it("builds a malloc'd linked list, shows it as nested structs, and frees it", () => {
    const t = ok(c(`#include <stdlib.h>
struct Node { int val; struct Node* next; };
int main() {
  struct Node* head = NULL;
  for (int i = 3; i >= 1; i--) {
    struct Node* n = (struct Node*)malloc(sizeof(struct Node));
    n->val = i;
    n->next = head;
    head = n;
  }
  int sum = 0;
  for (struct Node* p = head; p != NULL; p = p->next) sum += p->val;
  printf("%d\\n", sum);
  while (head) { struct Node* nx = head->next; free(head); head = nx; }
  return 0;
}`));
    expect(t.output).toEqual(["6"]);
    const mid = t.steps.find((s: any) => s.message.startsWith("int sum"));
    expect(mid.scope.head).toMatchObject({ __class: "Node", val: 1, next: { val: 2, next: { val: 3, next: null } } });
    expect(mid.heap.length).toBe(3);
    expect(t.steps.filter((s: any) => s.type === "free").length).toBe(3);
    expect(t.diagnostics.find((d: any) => d.title === "Memory leak")).toBeUndefined();
  });

  it("reports leaks, uninitialized reads and pointer swaps", () => {
    const t = ok(c(`#include <stdlib.h>
void swap(int* a, int* b) { int t = *a; *a = *b; *b = t; }
int main() {
  int x = 1, y = 2, z;
  swap(&x, &y);
  int w = z + 1;
  int* leak = malloc(4 * sizeof(int));
  leak[0] = 5;
  printf("%d %d\\n", x, y);
  return 0;
}`));
    expect(t.output).toEqual(["2 1"]);
    const titles = t.diagnostics.map((d: any) => d.title);
    expect(titles).toContain("Memory leak");
    expect(titles).toContain("Read of an uninitialized value");
  });

  it("crashes with a clear message on out-of-bounds, NULL dereference, use-after-free, double free", () => {
    expect(c(`int main() { int a[3] = {1,2,3}; int s = 0; for (int i = 0; i <= 3; i++) s += a[i]; return 0; }`).error).toMatchObject({ kind: "runtime", line: 1, message: expect.stringMatching(/Out-of-bounds access: a\[3\]/) });
    expect(c(`struct N { int v; }; int main() { struct N* p = NULL; p->v = 1; return 0; }`).error?.message).toMatch(/NULL pointer/);
    expect(c(`#include <stdlib.h>\nint main() { int* p = malloc(8); free(p); p[0] = 1; return 0; }`).error?.message).toMatch(/Use after free/);
    expect(c(`#include <stdlib.h>\nint main() { int* p = malloc(8); free(p); free(p); return 0; }`).error?.message).toMatch(/Double free/);
    expect(c(`int main() { int z = 0; int q = 5 / z; return 0; }`).error?.message).toMatch(/division by zero/);
  });

  it("handles char arrays, strings, structs by value, scanf", () => {
    const t = ok(c(`#include <string.h>
typedef struct { int x, y; } Point;
int main() {
  char name[16];
  int n;
  scanf("%s %d", name, &n);
  char greet[32] = "hi ";
  strcat(greet, name);
  Point a = {1, 2};
  Point b = a;
  b.x = 99;
  printf("%s %d %zu %d %d\\n", greet, n * 2, strlen(greet), a.x, b.x);
  return 0;
}`, "Ada 21"));
    expect(t.output).toEqual(["hi Ada 42 6 1 99"]);
  });

  it("detects signed overflow and syntax errors", () => {
    const t = ok(c(`int main() { int big = 2147483647; big = big + 1; return 0; }`));
    expect(t.diagnostics.map((d: any) => d.title)).toContain("Integer overflow");
    const e = c(`int main() { int x = 5 return 0; }`);
    expect(e.error).toMatchObject({ kind: "syntax", line: 1 });
  });
});

describe("C++", () => {
  it("vector, sort with lambda, range-for by reference, references", () => {
    const t = ok(cpp(`#include <bits/stdc++.h>
using namespace std;
void addOne(vector<int>& v) { for (auto& x : v) x++; }
void noop(vector<int> v) { v.push_back(100); }
int main() {
  vector<int> v = {5, 2, 8, 1};
  sort(v.begin(), v.end(), [](int a, int b) { return a > b; });
  addOne(v);
  noop(v);
  int a = 1, b = 2;
  swap(a, b);
  for (int x : v) cout << x << " ";
  cout << endl << a << b << " " << v.size() << endl;
  return 0;
}`));
    expect(t.output).toEqual(["9 6 3 2 ", "21 4"]);
    expect(t.steps.some((s: any) => s.types?.v === "vector<int>")).toBe(true);
  });

  it("stack, queue, priority_queue, map, set, pair", () => {
    const t = ok(cpp(`#include <bits/stdc++.h>
using namespace std;
int main() {
  stack<int> st; st.push(1); st.push(2); st.pop();
  queue<int> q; q.push(1); q.push(2); q.pop();
  priority_queue<int> pq; pq.push(3); pq.push(9); pq.push(1);
  priority_queue<int, vector<int>, greater<int>> mn; mn.push(3); mn.push(9); mn.push(1);
  map<string, int> freq;
  for (string w : {"b", "a", "b"}) freq[w]++;
  set<int> s = {3, 1, 2, 3};
  pair<int, string> p = make_pair(1, "one");
  cout << st.top() << q.front() << pq.top() << mn.top() << " " << freq["b"] << s.size() << p.second << endl;
  for (auto& [k, c] : freq) cout << k << c;
  cout << endl;
  if (freq.find("z") == freq.end()) cout << "nz" << endl;
  return 0;
}`));
    expect(t.output).toEqual(["1291 23one", "a1b2", "nz"]);
    const sc = last(t).scope;
    expect(sc.freq).toMatchObject({ __kind: "map", entries: [["a", 1], ["b", 2]] });
    expect(sc.s).toMatchObject({ __kind: "set", items: [1, 2, 3] });
    expect(last(t).types.pq).toBe("priority_queue<int>");
  });

  it("classes with constructors, init lists, methods, new/delete and this", () => {
    const t = ok(cpp(`#include <iostream>
using namespace std;
class Node { public: int val; Node* next; Node(int v) : val(v), next(nullptr) {} };
class List {
  Node* head = nullptr;
  int count = 0;
public:
  void push(int v) { Node* n = new Node(v); n->next = head; head = n; count++; }
  int size() { return count; }
  int sum() { int s = 0; for (Node* p = head; p; p = p->next) s += p->val; return s; }
  ~List() {}
  void clear() { while (head) { Node* nx = head->next; delete head; head = nx; } }
};
int main() {
  List l; l.push(1); l.push(2); l.push(3);
  cout << l.size() << " " << l.sum() << endl;
  l.clear();
  return 0;
}`));
    expect(t.output).toEqual(["3 6"]);
    expect(t.steps.filter((s: any) => s.type === "alloc").length).toBe(3);
    expect(t.steps.filter((s: any) => s.type === "free").length).toBe(3);
  });

  it("formats doubles like cout, strings, exceptions", () => {
    const t = ok(cpp(`#include <bits/stdc++.h>
using namespace std;
int safeDiv(int a, int b) { if (b == 0) throw runtime_error("divide by zero"); return a / b; }
int main() {
  double x = 3.14159265, y = 2.0, z = 1.0 / 3;
  cout << x << " " << y << " " << z << endl;
  cout << fixed << setprecision(2) << x << endl;
  string s = "hello";
  s += " world";
  s[0] = 'H';
  cout << s << " " << s.size() << " " << s.substr(0, 5) << " " << to_string(42) + "!" << endl;
  try { safeDiv(1, 0); } catch (const exception& e) { cout << "caught: " << e.what() << endl; }
  vector<int> v(3);
  try { v.at(5); } catch (out_of_range& e) { cout << "oor" << endl; }
  return 0;
}`));
    expect(t.output).toEqual(["3.14159 2 0.333333", "3.14", "Hello world 11 Hello 42!", "caught: divide by zero", "oor"]);
  });

  it("uncaught exception and vector out-of-bounds", () => {
    expect(cpp(`#include <stdexcept>\nint main() { throw std::invalid_argument("bad"); }`).error?.message).toMatch(/invalid_argument.*bad/);
    expect(cpp(`#include <vector>\nusing namespace std;\nint main() { vector<int> v = {1,2}; int x = v[2]; return 0; }`).error?.message).toMatch(/Out-of-bounds/);
  });

  it("reads input with cin and getline", () => {
    const t = ok(cpp(`#include <bits/stdc++.h>
using namespace std;
int main() { int n; cin >> n; vector<int> a(n); for (int i = 0; i < n; i++) cin >> a[i];
  long long s = accumulate(a.begin(), a.end(), 0LL); cout << s << " " << *max_element(a.begin(), a.end()) << endl; return 0; }`, "4\n3 9 2 5\n"));
    expect(t.output).toEqual(["19 9"]);
  });
});

describe("Java", () => {
  it("static methods, arrays, recursion, printing rules", () => {
    const t = ok(java(`public class Main {
  static int fib(int n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }
  public static void main(String[] args) {
    int[] arr = {5, 3, 1};
    java.util.Arrays.sort(arr);
    double avg = (arr[0] + arr[1] + arr[2]) / 3;
    double real = (arr[0] + arr[1] + arr[2]) / 3.0;
    char c = 'a';
    c++;
    System.out.println(Arrays.toString(arr) + " " + fib(7) + " " + avg + " " + real + " " + c + " " + (c + 1));
    System.out.printf("%.2f %d%n", 1.5, 7);
  }
}`));
    expect(t.output).toEqual(["[1, 3, 5] 13 3.0 3.0 b 99", "1.50 7"]);
  });

  it("collections: ArrayList, HashMap, HashSet, Stack, ArrayDeque, PriorityQueue, StringBuilder", () => {
    const t = ok(java(`import java.util.*;
public class Main {
  public static void main(String[] args) {
    List<Integer> list = new ArrayList<>();
    for (int i = 0; i < 4; i++) list.add(i * i);
    list.remove(0);
    Map<String, Integer> m = new HashMap<>();
    for (String w : "a b a c a".split(" ")) m.put(w, m.getOrDefault(w, 0) + 1);
    Set<Integer> seen = new HashSet<>();
    seen.add(2); seen.add(2);
    Stack<Integer> st = new Stack<>(); st.push(1); st.push(2); int top = st.pop();
    Deque<Integer> dq = new ArrayDeque<>(); dq.offer(1); dq.offer(2); int first = dq.poll();
    PriorityQueue<Integer> pq = new PriorityQueue<>((a, b) -> b - a); pq.add(3); pq.add(7); pq.add(5);
    StringBuilder sb = new StringBuilder();
    for (char ch : "abc".toCharArray()) sb.append(ch);
    System.out.println(list + " " + m.get("a") + " " + seen.size() + " " + top + first + " " + pq.peek() + " " + sb.reverse().toString());
    for (Map.Entry<String, Integer> e : m.entrySet()) System.out.print(e.getKey() + "=" + e.getValue() + ";");
    System.out.println();
  }
}`));
    expect(t.output).toEqual(["[1, 4, 9] 3 1 21 7 cba", "a=3;b=1;c=1;"]);
  });

  it("classes, inheritance, polymorphism, toString, linked nodes", () => {
    const t = ok(java(`public class Main {
  static class Node { int val; Node next; Node(int v) { val = v; } }
  static abstract class Shape { abstract double area(); public String toString() { return getName() + ":" + area(); } String getName() { return "shape"; } }
  static class Sq extends Shape { double s; Sq(double s) { this.s = s; } double area() { return s * s; } String getName() { return "sq"; } }
  public static void main(String[] args) {
    Node head = new Node(1);
    head.next = new Node(2);
    head.next.next = new Node(3);
    int sum = 0;
    for (Node p = head; p != null; p = p.next) sum += p.val;
    Shape sh = new Sq(1.5);
    System.out.println(sum + " " + sh);
  }
}`));
    expect(t.output).toEqual(["6 sq:2.25"]);
    const step = t.steps.find((s: any) => s.message.startsWith("int sum"));
    expect(step.scope.head).toMatchObject({ __class: "Node", val: 1, next: { val: 2, next: { val: 3, next: null } } });
  });

  it("exceptions: caught ArithmeticException, custom exception, uncaught AIOOBE, NPE", () => {
    const t = ok(java(`public class Main {
  static class MyEx extends Exception { MyEx(String m) { super(m); } }
  static void check(int x) throws MyEx { if (x < 0) throw new MyEx("negative: " + x); }
  public static void main(String[] args) {
    try { int z = 0; int r = 5 / z; } catch (ArithmeticException e) { System.out.println("caught " + e.getMessage()); }
    try { check(-2); } catch (MyEx e) { System.out.println(e.getMessage()); } finally { System.out.println("finally"); }
  }
}`));
    expect(t.output).toEqual(["caught / by zero", "negative: -2", "finally"]);
    const e = java(`public class Main { public static void main(String[] a) { int[] x = new int[3]; x[3] = 1; } }`);
    expect(e.error?.message).toBe('Exception in thread "main" java.lang.ArrayIndexOutOfBoundsException: Index 3 out of bounds for length 3');
    const npe = java(`public class Main { static class N { int v; } public static void main(String[] a) { N n = null; System.out.println(n.v); } }`);
    expect(npe.error?.message).toMatch(/NullPointerException/);
  });

  it("Scanner input and string methods", () => {
    const t = ok(java(`import java.util.Scanner;
public class Main { public static void main(String[] args) {
  Scanner sc = new Scanner(System.in);
  int n = sc.nextInt();
  String w = sc.next();
  String s = "Hello";
  System.out.println(n * 2 + " " + w.toUpperCase() + " " + s.charAt(1) + s.length() + s.substring(1, 3) + s.indexOf("l") + s.equals("Hello"));
} }`, "21 ada"));
    expect(t.output).toEqual(["42 ADA e5el2true"]);
  });

  it("flags == on Strings as a potential issue", () => {
    const t = ok(java(`public class Main { public static void main(String[] a) { String x = "ab"; String y = "a" + "b"; if (x == y) System.out.println("same"); } }`));
    const d = t.diagnostics.find((d: any) => d.title === "Comparing Strings with ==");
    expect(d?.confirmed).toBe(false);
  });

  it("reports missing main and unsupported features honestly", () => {
    expect(java(`public class Main { }`).error?.kind).toBe("unsupported");
    expect(java(`public class Main { public static void main(String[] a) { Runnable r = new Runnable() { int n; public void run() {} }; } }`).error?.message).toMatch(/Anonymous classes/);
    expect(java(`import java.util.*;\nimport java.util.stream.*;\npublic class Main { public static void main(String[] a) { List<Integer> xs = List.of(1); xs.stream().collect(Collectors.groupingBy(x -> x)); } }`).error?.kind).toBe("unsupported");
  });
});

describe("error locations", () => {
  it("reports a missing semicolon on the line where it is missing", () => {
    const e = runCFamily(`public class Main {\n  public static void main(String[] a) {\n    int x = 5\n    System.out.println(x);\n  }\n}`, "java", {});
    expect(e.error).toMatchObject({ kind: "syntax", line: 3 });
  });
});

describe("preprocessor macros", () => {
  it("expands function-like and multi-line macros", () => {
    const t = ok(c(`#include <stdio.h>
#define MAX(a, b) ((a) > (b) ? (a) : (b))
#define SQ(x) ((x) * (x))
#define FOR(i, n) for (int i = 0; i < (n); i++)
#define SHOW(x) \\
  printf("%d\\n", x)
int main() {
  int total = 0;
  FOR(k, 4) total += k;
  SHOW(MAX(3, total));
  SHOW(SQ(1 + 2));
  return 0;
}`));
    expect(t.output).toEqual(["6", "9"]);
    // lines after a continued #define keep their numbers
    expect(t.steps.some((s: any) => s.line === 9)).toBe(true);
  });

  it("honours #ifdef / #ifndef / #if / #else", () => {
    const t = ok(c(`#include <stdio.h>
#define DEBUG
#define LEVEL 2
#ifndef GUARD_H
#define GUARD_H 1
#endif
int main() {
#ifdef DEBUG
  printf("debug\\n");
#else
  printf("release\\n");
#endif
#if LEVEL
  printf("level\\n");
#endif
#if defined(NOPE) || 0
  printf("never\\n");
#endif
#if 0
  this is not code
#elif defined(GUARD_H)
  printf("guard\\n");
#endif
  return 0;
}`));
    expect(t.output).toEqual(["debug", "level", "guard"]);
  });

  it("rejects token pasting clearly", () => {
    const e = c(`#define CAT(a, b) a ## b\nint main() { return 0; }`);
    expect(e.error?.message).toMatch(/token pasting/);
  });
});

describe("C++ iterators over associative containers", () => {
  it("walks map and set with begin()/end(), ++ and ->", () => {
    const t = ok(cpp(`#include <bits/stdc++.h>
using namespace std;
int main() {
  map<string, int> m = {{"b", 2}, {"a", 1}, {"c", 3}};
  for (map<string, int>::iterator it = m.begin(); it != m.end(); ++it) { it->second *= 10; cout << it->first << "=" << it->second << " "; }
  cout << m["b"] << endl;
  set<int> s = {5, 1, 3};
  for (auto it = s.begin(); it != s.end(); it++) cout << *it << " ";
  cout << *s.lower_bound(2) << endl;
  auto f = m.find("zz");
  cout << (f == m.end()) << endl;
  return 0;
}`));
    expect(t.output).toEqual(["a=10 b=20 c=30 20", "1 3 5 3", "1"]);
  });

  it("reports dereferencing end()", () => {
    const e = cpp(`#include <map>\nusing namespace std;\nint main() {\n  map<int,int> m;\n  auto it = m.find(3);\n  int v = it->second;\n  return 0;\n}`);
    expect(e.error).toMatchObject({ line: 6 });
    expect(e.error?.message).toMatch(/end\(\)/);
  });
});

describe("Java language features", () => {
  it("dispatches interface default methods", () => {
    const t = ok(java(`public class Main {
  interface Shape { double area(); default String describe() { return "area=" + area(); } }
  static class Sq implements Shape { double s; Sq(double s) { this.s = s; } @Override public double area() { return s * s; } }
  public static void main(String[] args) { Shape a = new Sq(2); System.out.println(a.describe()); }
}`));
    expect(t.output).toEqual(["area=4.0"]);
  });

  it("runs anonymous classes and method references", () => {
    const t = ok(java(`import java.util.*;
public class Main {
  static int twice(int x) { return 2 * x; }
  public static void main(String[] args) {
    int base = 10;
    Comparator<Integer> byDist = new Comparator<Integer>() {
      @Override
      public int compare(Integer a, Integer b) { return Math.abs(a - base) - Math.abs(b - base); }
    };
    List<Integer> xs = new ArrayList<>(List.of(1, 12, 9, 30));
    xs.sort(byDist);
    List<Integer> ys = new ArrayList<>(List.of(3, 1, 2));
    ys.replaceAll(Main::twice);
    ys.sort(Integer::compare);
    List<String> ws = new ArrayList<>(List.of("bb", "a", "ccc"));
    ws.sort(Comparator.comparing(String::length).reversed());
    System.out.println(xs + " " + ys + " " + ws);
    ys.forEach(System.out::println);
  }
}`));
    expect(t.output).toEqual(["[9, 12, 1, 30] [2, 4, 6] [ccc, bb, a]", "2", "4", "6"]);
  });

  it("rejects anonymous classes with state", () => {
    const e = java(`public class Main {\n  public static void main(String[] a) {\n    Runnable r = new Runnable() { int n = 0; public void run() { n++; } };\n  }\n}`);
    expect(e.error?.message).toMatch(/Anonymous classes are supported only/);
  });

  it("evaluates basic streams", () => {
    const t = ok(java(`import java.util.*;
import java.util.stream.*;
public class Main {
  public static void main(String[] args) {
    List<Integer> xs = List.of(5, 3, 8, 3, 1);
    System.out.println(xs.stream().filter(x -> x % 2 == 1).distinct().sorted().collect(Collectors.toList()));
    System.out.println(IntStream.rangeClosed(1, 5).sum() + " " + xs.stream().mapToInt(Integer::intValue).max().getAsInt());
    System.out.println(xs.stream().map(String::valueOf).collect(Collectors.joining(",")));
    System.out.println(xs.stream().filter(x -> x > 100).findFirst().orElse(-1) + " " + xs.stream().reduce(0, Integer::sum));
    int[] arr = {4, 2, 9};
    System.out.println(Arrays.stream(arr).sum() + " " + xs.stream().anyMatch(x -> x == 8));
  }
}`));
    expect(t.output).toEqual(["[1, 3, 5]", "15 8", "5,3,8,3,1", "-1 20", "15 true"]);
  });
});
