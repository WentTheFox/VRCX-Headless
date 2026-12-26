using System;
using System.Collections.Generic;
using System.Linq;
using Xunit;
using Xunit.Abstractions;
using Xunit.Sdk;

[assembly: TestCaseOrderer("VRCX.Tests.RandomOrder", "VRCX.Tests")]
[assembly: TestCollectionOrderer("VRCX.Tests.RandomOrder", "VRCX.Tests")]

namespace VRCX.Tests
{
    /// <summary>
    /// Runs collections and the tests within them in a random order, so a test that leans on another's leftovers
    /// shows up. The seed is printed; set VRCX_TEST_SEED to it to run that order again.
    /// </summary>
    public sealed class RandomOrder : ITestCaseOrderer, ITestCollectionOrderer
    {
        private static readonly int Seed = ReadSeed();

        public IEnumerable<TTestCase> OrderTestCases<TTestCase>(IEnumerable<TTestCase> testCases)
            where TTestCase : ITestCase => Shuffle(testCases, testCase => testCase.UniqueID);

        public IEnumerable<ITestCollection> OrderTestCollections(IEnumerable<ITestCollection> testCollections) =>
            Shuffle(testCollections, collection => collection.DisplayName);

        // Sorted first, so the order depends on the seed alone and not on the order of discovery.
        private static IEnumerable<T> Shuffle<T>(IEnumerable<T> items, Func<T, string> name)
        {
            var list = items.OrderBy(name, StringComparer.Ordinal).ToArray();
            new Random(Seed).Shuffle(list);
            return list;
        }

        private static int ReadSeed()
        {
            var seed = int.TryParse(Environment.GetEnvironmentVariable("VRCX_TEST_SEED"), out var given)
                ? given
                : Random.Shared.Next();
            Console.WriteLine($"Test order seed: {seed}");
            return seed;
        }
    }
}
