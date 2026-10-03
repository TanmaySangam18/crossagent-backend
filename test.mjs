const res = await fetch('http://localhost:3001/relay', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    userId: 'test-user',
    userEmail: 'sangam.d@northeastern.edu',
    sourceAgent: 'ChatGPT',
    targetAgent: 'claude',
    message: 'What is the capital of Japan?',
    thread: []
  })
})
const data = await res.json()
console.log(JSON.stringify(data, null, 2))
