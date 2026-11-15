#include <cstdlib>
#include <vector>
#include <functional>

struct Config { double discount; };
Config config = {0.9};

int base(int id) {
  return std::rand() % 100;
}

double hidden(int id) {
  return config.discount * base(id);
}

void writer(std::vector<int>& xs) {
  xs.push_back(1);
}

int localMut() {
  std::vector<int> t;
  t.push_back(1);
  return (int)t.size();
}

int opaque(std::function<int(int)> cb, int x) {
  return cb(x);
}

int partial(std::vector<int> xs) {
  if (xs.size() < 0) throw "neg";
  return xs[0];
}
